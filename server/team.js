// Команда: членство пользователей в компаниях, роли, приглашения и журнал событий.
// Источник прав — таблица company_members; companies.user_id остаётся создателем компании.
import crypto from 'node:crypto';
import * as sb from './supabase.js';
import { cfg } from './config.js';
import { ROLES } from './catalog.js';

export const ROLE_IDS = ROLES.map(r => r.id);
export const isRole = r => ROLE_IDS.includes(r);
export const canManage = role => role === 'owner' || role === 'manager';

const enc = encodeURIComponent;
const sha = t => crypto.createHash('sha256').update(String(t)).digest('hex');
const now = () => new Date().toISOString();

// Компании пользователя. Первая — активная, если не выбрана другая.
export async function companiesOf(userId) {
  const rows = await sb.select(`company_members?select=role,company_id,companies(*)&user_id=eq.${Number(userId)}&status=eq.active&order=created_at`);
  return rows.filter(r => r.companies).map(r => ({ ...r.companies, member_role: r.role }));
}

export async function getCompany(userId) {
  const rows = await companiesOf(userId);
  if (rows.length) {
    const u = await sb.one(`users?select=active_company_id&id=eq.${Number(userId)}`);
    const active = rows.find(c => Number(c.id) === Number(u?.active_company_id));
    return active || rows[0];
  }
  // страховка на время миграции: компания, созданная до появления членства
  const c = await sb.one(`companies?select=*&user_id=eq.${Number(userId)}`);
  return c ? { ...c, member_role: 'owner' } : null;
}

export const membership = (companyId, userId) =>
  sb.one(`company_members?select=*&company_id=eq.${Number(companyId)}&user_id=eq.${Number(userId)}&status=eq.active`);

export async function members(companyId) {
  const rows = await sb.select(`company_members?select=user_id,role,status,created_at,users!company_members_user_id_fkey(id,email,name)&company_id=eq.${Number(companyId)}&status=eq.active&order=created_at`);
  return rows.map(r => ({ user_id: r.user_id, role: r.role, created_at: r.created_at, email: r.users?.email || '', name: r.users?.name || '' }));
}

export async function setOwner(companyId, userId) {
  await sb.insert('company_members', { company_id: Number(companyId), user_id: Number(userId), role: 'owner', status: 'active' },
    { prefer: 'resolution=merge-duplicates,return=minimal' });
}

export async function changeRole(companyId, userId, role) {
  if (!isRole(role)) return { error: 'Недопустимая роль', status: 400 };
  const m = await membership(companyId, userId);
  if (!m) return { error: 'Участник не найден', status: 404 };
  if (m.role === 'owner' && role !== 'owner') return { error: 'Смена собственника пока не поддерживается', status: 409 };
  if (role === 'owner' && m.role !== 'owner') return { error: 'Собственник в компании один', status: 409 };
  if (role === m.role) return { ok: true };
  await sb.update('company_members', `company_id=eq.${Number(companyId)}&user_id=eq.${Number(userId)}`, { role, updated_at: now() });
  await logEvent(companyId, userId, 'member.role_changed', null, { from: m.role, to: role });
  return { ok: true };
}

export async function removeMember(companyId, userId, by) {
  const m = await membership(companyId, userId);
  if (!m) return { error: 'Участник не найден', status: 404 };
  if (m.role === 'owner') {
    const owners = await sb.select(`company_members?select=user_id&company_id=eq.${Number(companyId)}&role=eq.owner&status=eq.active`);
    if (owners.length <= 1) return { error: 'Нельзя удалить единственного собственника', status: 409 };
  }
  await sb.update('company_members', `company_id=eq.${Number(companyId)}&user_id=eq.${Number(userId)}`, { status: 'removed', updated_at: now() });
  await sb.update('users', `id=eq.${Number(userId)}&active_company_id=eq.${Number(companyId)}`, { active_company_id: null });
  await logEvent(companyId, by, 'member.removed', null, { user_id: Number(userId), role: m.role });
  return { ok: true };
}

// ---------- приглашения ----------
export async function createInvite(companyId, email, role, by) {
  const e = String(email || '').trim().toLowerCase().slice(0, 120);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) return { error: 'Укажите корректный e-mail', status: 400 };
  if (!isRole(role) || role === 'owner') return { error: 'Недопустимая роль для приглашения', status: 400 };
  const found = await sb.select(`users?select=id&email=ilike.${enc(e)}&limit=1`);
  if (found[0]) {
    const m = await sb.one(`company_members?select=role,status&company_id=eq.${Number(companyId)}&user_id=eq.${Number(found[0].id)}`);
    if (m && m.status !== 'removed') return { error: 'Этот человек уже в команде', status: 409 };
  }
  const token = crypto.randomBytes(24).toString('hex');
  const expires = new Date(Date.now() + cfg.inviteTtlDays * 864e5).toISOString();
  try {
    await sb.insert('invites', { company_id: Number(companyId), email: e, role, token_hash: sha(token), expires_at: expires, invited_by: Number(by) }, { prefer: 'return=minimal' });
  } catch { return { error: 'Приглашение этому адресу уже отправлено', status: 409 }; }
  await logEvent(companyId, by, 'invite.created', null, { email: e, role });
  return { email: e, role, expires, token, link: `${cfg.publicUrl}/invite?token=${token}` };
}

export async function invites(companyId) {
  const rows = await sb.select(`invites?select=id,email,role,status,expires_at,created_at&company_id=eq.${Number(companyId)}&status=eq.pending&order=id.desc`);
  return rows.map(r => ({ ...r, expired: new Date(r.expires_at) <= new Date() }));
}

export async function revokeInvite(companyId, id) {
  await sb.update('invites', `id=eq.${Number(id)}&company_id=eq.${Number(companyId)}`, { status: 'revoked' });
  return { ok: true };
}

export async function inviteByToken(token) {
  const t = String(token || '').trim();
  if (!t) return null;
  return sb.one(`invites?select=*,companies(name,inn)&token_hash=eq.${sha(t)}`);
}

export async function acceptInvite(token, user) {
  const inv = await inviteByToken(token);
  if (!inv) return { error: 'Приглашение не найдено', status: 404 };
  if (inv.status !== 'pending') return { error: 'Приглашение уже использовано или отозвано', status: 409 };
  if (new Date(inv.expires_at) <= new Date()) return { error: 'Срок приглашения истёк', status: 410 };
  if (String(user.email || '').toLowerCase() !== String(inv.email).toLowerCase()) return { error: 'Приглашение выдано на другой e-mail', status: 403 };
  await sb.insert('company_members', { company_id: Number(inv.company_id), user_id: Number(user.id), role: inv.role, status: 'active', invited_by: inv.invited_by },
    { prefer: 'resolution=merge-duplicates,return=minimal' });
  await sb.update('invites', `id=eq.${inv.id}`, { status: 'accepted', accepted_by: Number(user.id), accepted_at: now() });
  await sb.update('users', `id=eq.${user.id}`, { active_company_id: Number(inv.company_id) });
  await logEvent(inv.company_id, user.id, 'invite.accepted', null, { role: inv.role });
  return { ok: true, companyId: inv.company_id, role: inv.role, company: inv.companies || null };
}

export async function selectCompany(userId, companyId) {
  const m = await membership(companyId, userId);
  if (!m) return { error: 'Вы не участник этой компании', status: 403 };
  await sb.update('users', `id=eq.${Number(userId)}`, { active_company_id: Number(companyId) });
  return { ok: true };
}

// ---------- журнал ----------
export async function logEvent(companyId, userId, kind, reqCode = null, data = {}) {
  try {
    await sb.insert('company_events', { company_id: Number(companyId), user_id: userId ? Number(userId) : null, kind, req_code: reqCode, data },
      { prefer: 'return=minimal' });
  } catch { /* аудит не должен ломать основное действие */ }
}
