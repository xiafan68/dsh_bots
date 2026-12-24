import test from 'node:test'
import assert from 'node:assert/strict'
import { effectiveSkillItems, renderSkillDiff, renderSkillPrompt, skillDiff } from '../src/realtime/host-tools.mjs'

const skill = (name, source, description, path) => ({
  name,
  source,
  description,
  invocation: { modelInvocable: true },
  resourceBase: path ? { kind: 'directory', path } : undefined,
})

test('Realtime skills metadata follows native discovery and keeps project skills visible', () => {
  const rows = [
    skill('user-a', 'user-dsh', '个人技能', 'C:/Users/me/.dsh/skills/user-a'),
    skill('user-b', 'user-dsh', '未选择技能', 'C:/Users/me/.dsh/skills/user-b'),
    skill('project-a', 'project-dsh', '项目技能', 'C:/repo/.dsh/skills/project-a'),
  ]
  assert.deepEqual(effectiveSkillItems(rows, { skills: [] }).map(item => item.name), ['project-a', 'user-a', 'user-b'])
  assert.deepEqual(effectiveSkillItems(rows, { skills: ['user-a'] }).map(item => item.name), ['project-a', 'user-a'])
  const prompt = renderSkillPrompt(effectiveSkillItems(rows, { skills: [] }))
  assert.match(prompt, /^## 可用 Skills/m)
  assert.doesNotMatch(prompt, /可用 DSH Skills/)
  assert.match(prompt, /user-a/)
  assert.match(prompt, /C:\/Users\/me\/.dsh\/skills\/user-a/)
  assert.match(prompt, /完整 SKILL\.md/)
})

test('Realtime skills changes become a compact event notice', () => {
  const before = [skill('same', 'user-dsh', '旧描述', 'C:/old/same'), skill('removed', 'user-dsh', '删除', 'C:/old/removed')]
  const after = [skill('same', 'user-dsh', '新描述', 'C:/new/same'), skill('added', 'user-dsh', '新增', 'C:/new/added')]
  const diff = skillDiff(before, after)
  const notice = renderSkillDiff(diff)
  assert.match(notice, /新增：added/)
  assert.match(notice, /更新：same/)
  assert.match(notice, /删除或暂不可用：removed/)
  assert.match(notice, /不改变当前用户目标/)
})
