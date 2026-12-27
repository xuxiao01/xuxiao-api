'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pendingMigrations } = require('./migrate.cjs');

test('only approved pending migrations can pass the mianjing database gate', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mianjing-migration-gate-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const newMigration = '20261227000000_focus_records_revision';
  const otherProduct = '20261025000000_add_ningxia_content_item_cities';
  const applied = new Set([
    '20261102000000_add_mianjing',
    '20261206000000_add_mianjing_personal_data',
    '20261206010000_add_focus_allocations',
    '20261207000000_add_focus_subtasks',
    '20261207010000_add_account_focus',
    '20261214000000_multi_parent_focus',
    '20261215000000_add_mianjing_memos',
    '20261217000000_notebook_problem_tags',
    '20261226000000_focus_ai',
    '20261226010000_focus_intent',
  ]);
  fs.mkdirSync(path.join(root, newMigration));
  assert.deepEqual(pendingMigrations(root, applied), [newMigration]);

  fs.mkdirSync(path.join(root, otherProduct));
  assert.throws(() => pendingMigrations(root, applied), /Unapproved pending migration/);
  applied.add(otherProduct);
  assert.deepEqual(pendingMigrations(root, applied), [newMigration]);
  applied.add(newMigration);
  assert.deepEqual(pendingMigrations(root, applied), []);
});
