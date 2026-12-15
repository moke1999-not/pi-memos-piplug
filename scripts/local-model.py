"""Offline Transformers model server for a PI-Desktop OpenAI-compatible connection."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer

os.environ['HF_HUB_OFFLINE'] = '1'
os.environ['TRANSFORMERS_OFFLINE'] = '1'
os.environ['HF_HUB_DISABLE_TELEMETRY'] = '1'


def digest(path, key):
    for file in sorted(path.iterdir()):
        if file.is_file() and file.suffix in {'.safetensors', '.json', '.model', '.txt', '.jinja'}:
            key.update(file.name.encode() + b'\0')
            with file.open('rb') as stream:
                key.update(hashlib.file_digest(stream, 'sha256').digest())


class Model:
    def __init__(self, args):
        import torch
        from transformers import AutoModelForCausalLM, AutoTokenizer, DynamicCache
        from safetensors.torch import load_file, save_file

        self.torch, self.cache_type = torch, DynamicCache
        self.args = args
        self.prefix = []
        self.cache_layers = ()
        self.cache_state = 'disabled'
        self.calls = 0
        self.kv_calls = 0
        torch.set_num_threads(args.threads)
        self.tokenizer = AutoTokenizer.from_pretrained(args.model_dir, local_files_only=True, trust_remote_code=False)
        self.model = AutoModelForCausalLM.from_pretrained(
            args.model_dir, local_files_only=True, use_safetensors=True, trust_remote_code=False, dtype='auto',
        ).to(args.device).eval()
        if args.adapter_dir:
            from peft import PeftModel

            if not (args.adapter_dir / 'adapter_model.safetensors').is_file():
                raise ValueError('LoRA adapter must have adapter_model.safetensors')
            self.model = PeftModel.from_pretrained(self.model, args.adapter_dir, local_files_only=True).eval()
        limit = getattr(self.model.config, 'max_position_embeddings', args.context_tokens)
        self.context = min(args.context_tokens, limit or args.context_tokens)
        if not args.prefix:
            return
        key = hashlib.sha256(b'pi-memos-kv-v1\0' + str(torch.__version__).encode())
        digest(args.model_dir, key)
        if args.adapter_dir:
            key.update(b'\0adapter\0')
            digest(args.adapter_dir, key)
        for source in args.prefix:
            with source.open('rb') as stream:
                data = stream.read(65537)
            if not data or len(data) > 65536:
                raise ValueError('Each prefix file must contain between 1 and 65536 bytes')
            self.prefix.extend(self.tokenizer.encode(data.decode('utf-8') + '\n\n', add_special_tokens=False))
        if not 0 < len(self.prefix) < self.context - 32:
            raise ValueError('Prefix exceeds the configured context limit')
        key.update(json.dumps(self.prefix).encode())
        args.cache_dir.mkdir(parents=True, exist_ok=True)
        file = args.cache_dir / (key.hexdigest() + '.safetensors')
        if file.exists():
            tensors = load_file(file, device=args.device)
            self.cache_layers = tuple((tensors[f'{i}.key'], tensors[f'{i}.value']) for i in range(len(tensors) // 2))
            self.cache_state = 'loaded'
        else:
            ids = torch.tensor([self.prefix], device=args.device)
            # Prefill one continuous prefix so each segment has correct token positions.
            with torch.no_grad():
                cache = self.model(input_ids=ids, use_cache=True).past_key_values
                self.cache_layers = tuple((layer.keys, layer.values) for layer in cache.layers)
            tensors = {f'{i}.{name}': value.detach().cpu().contiguous()
                       for i, layer in enumerate(self.cache_layers) for name, value in zip(('key', 'value'), layer)}
            temporary = file.with_name(file.name + '.' + secrets.token_hex(8) + '.tmp')
            try:
                save_file(tensors, temporary)
                os.replace(temporary, file)
            finally:
                temporary.unlink(missing_ok=True)
            self.cache_state = 'created'
        if not self.cache_layers or any(key.shape[-2] != len(self.prefix) or key.shape != value.shape
                                        for key, value in self.cache_layers):
            raise ValueError('Invalid cached KV tensor shapes')

    def complete(self, request):
        messages = request.get('messages')
        if not isinstance(messages, list) or not 1 <= len(messages) <= 64:
            raise ValueError('Expected 1 to 64 messages')
        text_messages = []
        for message in messages:
            if not isinstance(message, dict) or message.get('role') not in ('system', 'user', 'assistant'):
                raise ValueError('Messages must use plain text')
            content = message.get('content')
            if isinstance(content, list) and all(isinstance(part, dict) and part.get('type') == 'text'
                                                  and isinstance(part.get('text'), str) for part in content):
                content = '\n'.join(part['text'] for part in content)
            if not isinstance(content, str):
                raise ValueError('Messages must use plain text')
            text_messages.append({'role': message['role'], 'content': content})
        count = request.get('max_completion_tokens', request.get('max_tokens', 128))
        if type(count) is not int or not 1 <= count <= 4096:
            raise ValueError('Invalid max_tokens')
        prompt = self.tokenizer.apply_chat_template(text_messages, tokenize=True, add_generation_prompt=True)
        ids = self.torch.tensor([self.prefix + prompt], device=self.args.device)
        if ids.shape[1] + count > self.context:
            raise ValueError('Request exceeds configured context')
        with self.torch.no_grad():
            override = {}
            if self.cache_layers:
                layer_copy = tuple((key.clone(), value.clone()) for key, value in self.cache_layers)
                override['past_key_values'] = self.cache_type.from_legacy_cache(layer_copy)
            result = self.model.generate(input_ids=ids, attention_mask=self.torch.ones_like(ids),
                                         max_new_tokens=count, do_sample=False,
                                         pad_token_id=self.tokenizer.eos_token_id, **override)
        generated = result[0, ids.shape[1]:]
        content = self.tokenizer.decode(generated, skip_special_tokens=True)
        self.calls += 1
        if 'past_key_values' in override:
            self.kv_calls += 1
        return content, ids.shape[1], len(generated)


class ImageTextModel:
    def __init__(self, args):
        import torch
        from transformers import CLIPImageProcessor, CLIPModel, PreTrainedTokenizerFast

        self.torch, self.device = torch, args.device
        self.calls = 0
        torch.set_num_threads(args.threads)
        self.model = CLIPModel.from_pretrained(args.clip_dir, local_files_only=True, use_safetensors=True).to(args.device).eval()
        self.images = CLIPImageProcessor.from_pretrained(args.clip_dir, local_files_only=True)
        self.text = PreTrainedTokenizerFast(tokenizer_file=str(args.clip_dir / 'tokenizer.json'),
                                            pad_token='<|endoftext|>', model_max_length=self.model.config.text_config.max_position_embeddings)

    def embed(self, request):
        import base64
        from io import BytesIO
        from PIL import Image

        rows = request.get('input')
        if not isinstance(rows, list) or not 1 <= len(rows) <= 16:
            raise ValueError('Expected 1 to 16 embedding inputs')
        result = []
        for index, row in enumerate(rows):
            if isinstance(row, str):
                row = {'text': row}
            if not isinstance(row, dict) or len(row) != 1:
                raise ValueError('Embedding input must specify one text or image')
            with self.torch.inference_mode():
                if isinstance(row.get('text'), str) and 0 < len(row['text']) <= 16000:
                    data = self.text(row['text'], return_tensors='pt', truncation=True, return_token_type_ids=False).to(self.device)
                    vector = self.model.get_text_features(**data)
                elif isinstance(row.get('image'), str) and len(row['image']) <= 1398104:
                    try:
                        with Image.open(BytesIO(base64.b64decode(row['image'], validate=True))) as image:
                            if image.width * image.height > 16777216:
                                raise ValueError('Image exceeds pixel limit')
                            data = self.images(images=image.convert('RGB'), return_tensors='pt').to(self.device)
                    except (OSError, Image.DecompressionBombError) as error:
                        raise ValueError('Invalid image') from error
                    vector = self.model.get_image_features(**data)
                else:
                    raise ValueError('Invalid embedding input')
            vector = self.torch.nn.functional.normalize(vector.float(), dim=-1)[0].tolist()
            result.append({'object': 'embedding', 'index': index, 'embedding': vector})
        self.calls += 1
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__,
                                     epilog='Use @FILE to read one UTF-8 argument per line. Keep the token in the environment.')
    model_source = parser.add_mutually_exclusive_group(required=True)
    model_source.add_argument('--model-dir', type=Path)
    model_source.add_argument('--clip-dir', type=Path)
    parser.add_argument('--model', required=True, help='Model ID advertised to PI-Desktop')
    parser.add_argument('--adapter-dir', type=Path)
    parser.add_argument('--prefix', type=Path, action='append', default=[])
    parser.add_argument('--cache-dir', type=Path)
    parser.add_argument('--port', type=int, default=18922)
    parser.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    parser.add_argument('--threads', type=int, default=4)
    parser.add_argument('--context-tokens', type=int, default=4096)
    argv = sys.argv[1:]
    if len(argv) == 1 and argv[0].startswith('@'):
        try:
            argv = Path(argv[0][1:]).read_text(encoding='utf-8-sig').splitlines()
        except (OSError, UnicodeError):
            parser.error('Cannot read the UTF-8 argument file')
    args = parser.parse_args(argv)
    token = os.environ.get('PI_MEMOS_MODEL_TOKEN', '')
    if len(token) < 32 or not token.isascii() or any(not 33 <= ord(char) <= 126 for char in token):
        parser.error('Set PI_MEMOS_MODEL_TOKEN to a private ASCII token of at least 32 characters')
    if (not 0 <= args.port <= 65535 or not 1 <= args.threads <= 32 or not 256 <= args.context_tokens <= 32768
            or len(args.model) > 128 or not args.model.strip() or len(args.prefix) > 8
            or bool(args.prefix) != bool(args.cache_dir)):
        parser.error('Invalid local model parameters. Prefix files require --cache-dir')
    if args.clip_dir and (args.prefix or args.adapter_dir):
        parser.error('KV prefixes and LoRA require a causal text model')
    model = ImageTextModel(args) if args.clip_dir else Model(args)
    route = '/v1/embeddings' if args.clip_dir else '/v1/chat/completions'

    class Handler(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, *_args):
            pass

        def send_json(self, status, value):
            value = json.dumps(value).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(value)))
            self.end_headers()
            self.wfile.write(value)

        def authorised(self):
            proof = self.headers.get('Authorization', '').encode('utf-8')
            if secrets.compare_digest(proof, ('Bearer ' + token).encode()):
                return True
            self.send_json(401, {'error': 'Unauthorized'})
            return False

        def do_GET(self):
            if not self.authorised():
                return
            if self.path == '/v1/models':
                self.send_json(200, {'object': 'list', 'data': [{'id': args.model, 'object': 'model'}]})
            elif self.path == '/health':
                details = {'kind': 'image-text-embedding'} if args.clip_dir else {
                    'kind': 'chat', 'kv': model.cache_state, 'prefixTokens': len(model.prefix),
                    'loraLoaded': args.adapter_dir is not None,
                    'kvCompleted': model.kv_calls,
                }
                self.send_json(200, {'status': 'ready', 'model': args.model, 'device': args.device,
                                     'completed': model.calls, **details})
            else:
                self.send_json(404, {'error': 'Unknown route'})

        def do_POST(self):
            if not self.authorised():
                return
            if self.path != route:
                return self.send_json(404, {'error': 'Unknown route'})
            try:
                size = int(self.headers.get('Content-Length', '0'))
                if not 1 <= size <= (1500000 if args.clip_dir else 262144):
                    raise ValueError('Invalid input size')
                request = json.loads(self.rfile.read(size))
                if not isinstance(request, dict) or request.get('model') != args.model:
                    raise ValueError('Unknown model')
                if args.clip_dir:
                    return self.send_json(200, {'object': 'list', 'data': model.embed(request), 'model': args.model})
                content, input_tokens, output_tokens = model.complete(request)
            except (ValueError, UnicodeError) as error:
                return self.send_json(400, {'error': str(error)})
            except Exception as error:
                print(f'Inference failed: {type(error).__name__}', file=sys.stderr, flush=True)
                return self.send_json(500, {'error': 'Local model inference failed'})
            info = {'id': 'memos-' + secrets.token_hex(12), 'model': args.model}
            if request.get('stream') is True:
                chunks = [dict(info, object='chat.completion.chunk', choices=[{'index': 0, 'delta': delta, 'finish_reason': reason}])
                          for delta, reason in [({'role': 'assistant', 'content': content}, None), ({}, 'stop')]]
                body = ''.join(f'data: {json.dumps(chunk)}\n\n' for chunk in chunks) + 'data: [DONE]\n\n'
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                self.wfile.write(body.encode('utf-8'))
            else:
                self.send_json(200, dict(info, object='chat.completion', choices=[{'index': 0,
                    'message': {'role': 'assistant', 'content': content}, 'finish_reason': 'stop'}],
                    usage={'prompt_tokens': input_tokens, 'completion_tokens': output_tokens,
                           'total_tokens': input_tokens + output_tokens}))

    with HTTPServer(('127.0.0.1', args.port), Handler) as server:
        print(json.dumps({'port': server.server_port, 'model': args.model, 'route': route}), flush=True)
        server.serve_forever()


if __name__ == '__main__':
    main()
