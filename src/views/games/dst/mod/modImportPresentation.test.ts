import assert from 'node:assert/strict'
import { it } from 'node:test'
import { validateModImportIds } from './modImportPresentation.ts'

it('accepts recognized IDs and flags missing, duplicate and reserved IDs before installation', () => {
  assert.equal(validateModImportIds([{ itemId: 'a', workshopId: ' 123 ' }, { itemId: 'b', workshopId: '456' }], []).size, 0)
  const errors = validateModImportIds([
    { itemId: 'a', workshopId: '123' }, { itemId: 'b', workshopId: ' 123 ' },
    { itemId: 'c', workshopId: '' }, { itemId: 'd', workshopId: '0' }, { itemId: 'e', workshopId: '999' },
  ], ['999'])
  assert.equal(errors.size, 5)
  assert.match(errors.get('a')!, /重复/)
  assert.match(errors.get('b')!, /重复/)
  assert.match(errors.get('c')!, /有效/)
  assert.match(errors.get('e')!, /保留/)

  const blacklistedErrors = validateModImportIds(
    [
      { itemId: 'blk1', workshopId: '351325790' },
      { itemId: 'blk2', workshopId: '222222' },
    ],
    [],
    { 351325790: '导致崩服', 222222: '' },
  )
  assert.equal(blacklistedErrors.size, 2)
  assert.match(blacklistedErrors.get('blk1')!, /全局禁用（原因：导致崩服）/)
  assert.equal(blacklistedErrors.get('blk2'), '该 Mod 已被全局禁用，无法导入')

  const arrayBlacklistErrors = validateModImportIds(
    [{ itemId: 'blk3', workshopId: '333333' }],
    [],
    ['333333'],
  )
  assert.equal(arrayBlacklistErrors.get('blk3'), '该 Mod 已被全局禁用，无法导入')
})
