const assert = require('node:assert/strict');
const test = require('node:test');
const { cleanSettings } = require('../control.cjs');

const valid = {
  localMemoryPath: 'D:\\PI-Desktop\\memos-data', userId: 'local-user', libraryNames: '资料',
  projectIsolation: true, skillLearning: false, skillFollowModel: false, skillPort: 18806, managerPort: 18807,
};

test('local settings validate the explicit directory and preserve optional skill service ports', () => {
  assert.deepEqual(cleanSettings(valid), { ...valid, sessionIsolation: false, skillLightweight: false, skillScopeLibrary: '', ordinaryRecall: false, sharedProjectFolders: '', projectIsolationFolders: '', sessionIsolationFolders: '' });
  assert.equal(cleanSettings({ ...valid, skillLightweight: true }).skillLightweight, true);
  assert.throws(() => cleanSettings({ ...valid, skillLightweight: 'true' }), /轻量学习开关/);
  assert.equal(cleanSettings({ ...valid, skillScopeLibrary: ' notes ' }).skillScopeLibrary, 'notes');
  assert.throws(() => cleanSettings({ ...valid, port: 8000 }), /不支持的选项/);
  assert.throws(() => cleanSettings({ ...valid, remoteConfig: true }), /不支持的选项/);
  assert.equal(cleanSettings({ ...valid, ordinaryRecall: true }).ordinaryRecall, true);
  assert.throws(() => cleanSettings({ ...valid, ordinaryRecall: 'true' }), /召回开关/);
  assert.throws(() => cleanSettings({ ...valid, skillPort: 18807 }), /不能相同/);
  assert.throws(() => cleanSettings({ ...valid, localMemoryPath: 'relative\\path' }), /绝对路径/);
  assert.equal(cleanSettings({ ...valid, sharedProjectFolders: 'D:\\work\\a\nD:\\work\\b' }).sharedProjectFolders, 'D:\\work\\a\nD:\\work\\b');
  assert.throws(() => cleanSettings({ ...valid, sharedProjectFolders: 'relative\\folder' }), /绝对路径/);
  assert.throws(() => cleanSettings({ ...valid, sharedProjectFolders: 'D:\\work\\a\nD:\\work\\a' }), /不能重复/);
  assert.throws(() => cleanSettings({ ...valid, projectIsolationFolders: 'D:\\work\\a', sessionIsolationFolders: 'd:\\WORK\\A' }), /不能同时/);
  assert.throws(() => cleanSettings({ ...valid, localMemoryPath: 'D:\\' }), /盘符根目录/);
});
