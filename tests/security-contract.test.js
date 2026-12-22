const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const schema = fs.readFileSync(path.join(__dirname, "..", "supabase-schema.sql"), "utf8");
const cloud = fs.readFileSync(path.join(__dirname, "..", "cloud-engine.js"), "utf8");

test("financial RLS policies allow members to read but restrict writes to project admins", () => {
  assert.match(schema, /CREATE POLICY "unmatched_select_member" ON public\.unmatched_deposits[\s\S]*?FOR SELECT USING \(public\.is_project_member\(project_id\)\)/);
  assert.match(schema, /CREATE POLICY "unmatched_insert_admin" ON public\.unmatched_deposits[\s\S]*?FOR INSERT WITH CHECK \(public\.is_project_admin\(project_id\)\)/);
  assert.match(schema, /CREATE POLICY "unmatched_update_admin" ON public\.unmatched_deposits[\s\S]*?FOR UPDATE USING \(public\.is_project_admin\(project_id\)\)[\s\S]*?WITH CHECK \(public\.is_project_admin\(project_id\)\)/);
  assert.match(schema, /CREATE POLICY "ledger_select_member" ON public\.ledger_entries[\s\S]*?FOR SELECT USING \(public\.is_project_member\(project_id\)\)/);
  assert.match(schema, /CREATE POLICY "ledger_insert_admin" ON public\.ledger_entries[\s\S]*?FOR INSERT WITH CHECK \(public\.is_project_admin\(project_id\)\)/);
  assert.match(schema, /CREATE POLICY "ledger_update_admin" ON public\.ledger_entries[\s\S]*?FOR UPDATE USING \(public\.is_project_admin\(project_id\)\)[\s\S]*?WITH CHECK \(public\.is_project_admin\(project_id\)\)/);
  assert.doesNotMatch(schema, /CREATE POLICY "(?:unmatched|ledger)_tenant_access"[\s\S]*?FOR ALL/);
});

test("production client does not expose a role-switching test hook", () => {
  assert.doesNotMatch(cloud, /setRoleForTest/);
});
