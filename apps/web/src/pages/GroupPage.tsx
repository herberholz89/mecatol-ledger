import { zodResolver } from '@hookform/resolvers/zod';
import {
  canEditGame,
  canManageGroup,
  canRemoveMember,
  GROUP_NAME_MAX,
  groupBodySchema,
  INVITE_DAYS,
  type GroupBody,
  type GroupDetail,
  type GroupInvite,
  type GroupMember,
} from '@mecatol/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { Link, useNavigate, useParams } from 'react-router';
import {
  addGroupMember,
  ApiError,
  createInvite,
  deleteGroup,
  fetchGroup,
  fetchInvites,
  fetchUsers,
  removeMember,
  renameGroup,
  revokeInvite,
  setMemberRole,
} from '../api.js';
import { DuplicateGames } from '../components/DuplicateGames.js';
import { buttonClass, Field, FormError, inputClass, smallButtonClass } from '../components/form.js';
import { queryKeys } from '../queries.js';
import { useGroups } from '../useGroups.js';
import { useMe } from '../useMe.js';
import { NotFoundPage } from './NotFoundPage.js';

const dateTime = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const date = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });

/** The join link for a token, on whatever host the app is open on. */
const joinUrl = (token: string) => `${window.location.origin}/join/${token}`;

/** Refreshes the group, the header's group list (names, roles) and player lists, which show group names. */
function useRefreshGroup(id: number) {
  const queryClient = useQueryClient();
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.group(id) }),
      queryClient.invalidateQueries({ queryKey: queryKeys.groups }),
      queryClient.invalidateQueries({ queryKey: queryKeys.allPlayers }),
    ]);
}

export function GroupPage() {
  const id = Number(useParams().id);
  const valid = Number.isSafeInteger(id) && id > 0;
  const group = useQuery({ queryKey: queryKeys.group(id), queryFn: () => fetchGroup(id), enabled: valid });
  const me = useMe();
  const { roleIn, selected, select } = useGroups();

  if (!valid || (group.error instanceof ApiError && group.error.status === 404)) return <NotFoundPage />;
  if (group.isPending) return <p>Loading…</p>;
  if (group.isError) return <FormError message={group.error.message} />;

  const g = group.data;
  const role = roleIn(g.id);
  const manages = canManageGroup(me.data, role);
  const isAdmin = me.data?.role === 'admin';
  return (
    <section className="max-w-2xl space-y-8">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold break-words">{g.name}</h1>
        <p className="text-sm text-slate-500">
          {g.members.length} {g.members.length === 1 ? 'member' : 'members'} · {g.players} {g.players === 1 ? 'player' : 'players'} · {g.games}{' '}
          {g.games === 1 ? 'game' : 'games'} · since {date(g.createdAt)}
        </p>
        {role && selected?.id !== g.id && (
          <button type="button" className={smallButtonClass} onClick={() => select(g.id)}>
            Switch to this group
          </button>
        )}
      </div>
      {manages && <RenameGroup group={g} />}
      <Members group={g} manages={manages} />
      {isAdmin && <AddMember group={g} />}
      {manages && <Invites groupId={g.id} />}
      {canEditGame(me.data, role) && <PlayersAndGames group={g} member={!!role} />}
      {manages && <DeleteGroup group={g} />}
    </section>
  );
}

function RenameGroup({ group }: { group: GroupDetail }) {
  const refresh = useRefreshGroup(group.id);
  const form = useForm<GroupBody>({ resolver: zodResolver(groupBodySchema), defaultValues: { name: group.name } });
  const save = useMutation({
    mutationFn: (body: GroupBody) => renameGroup(group.id, body),
    onSuccess: async (saved) => {
      form.reset({ name: saved.name });
      await refresh();
    },
  });
  return (
    <form onSubmit={form.handleSubmit((v) => save.mutate(v))} className="space-y-3" noValidate>
      <Field label="Group name" maxLength={GROUP_NAME_MAX} error={form.formState.errors.name?.message} {...form.register('name')} />
      <FormError message={save.error?.message ?? null} />
      <button type="submit" className={buttonClass} disabled={save.isPending || !form.formState.isDirty}>
        {save.isPending ? 'Saving…' : 'Rename'}
      </button>
    </form>
  );
}

function Members({ group, manages }: { group: GroupDetail; manages: boolean }) {
  const owners = group.members.filter((m) => m.role === 'owner').length;
  return (
    <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
      <h2 className="text-lg font-medium">Members</h2>
      <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-800">
        {group.members.map((m) => (
          <MemberRow key={m.userId} groupId={group.id} member={m} manages={manages} lastOwner={m.role === 'owner' && owners === 1} />
        ))}
      </ul>
    </section>
  );
}

function MemberRow({ groupId, member, manages, lastOwner }: { groupId: number; member: GroupMember; manages: boolean; lastOwner: boolean }) {
  const me = useMe();
  const { roleIn } = useGroups();
  const navigate = useNavigate();
  const refresh = useRefreshGroup(groupId);
  const queryClient = useQueryClient();
  const self = me.data?.id === member.userId;
  const name = member.displayName ?? 'Someone without a display name';

  const role = useMutation({
    mutationFn: () => setMemberRole(groupId, member.userId, member.role === 'owner' ? 'member' : 'owner'),
    onSuccess: () => refresh(),
  });
  const remove = useMutation({
    mutationFn: () => removeMember(groupId, member.userId),
    onSuccess: async () => {
      if (self) {
        await navigate('/account', { replace: true });
        queryClient.removeQueries({ queryKey: queryKeys.groupInvites(groupId) });
      }
      await refresh();
    },
  });
  const error = role.error?.message ?? remove.error?.message ?? null;
  const canRemove = canRemoveMember(me.data, roleIn(groupId), member.userId);
  const lastOwnerHint = 'Make someone else an owner first';

  return (
    <li className="space-y-2 py-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <span className="flex-1 font-medium">
          {name}
          {self && <span className="font-normal text-slate-500"> (you)</span>}
        </span>
        {member.role === 'owner' && (
          <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-xs text-indigo-700 dark:bg-indigo-950 dark:text-indigo-300">owner</span>
        )}
        <span className="text-xs text-slate-500">joined {date(member.joinedAt)}</span>
        {manages && (
          <button
            type="button"
            className={smallButtonClass}
            disabled={role.isPending || lastOwner}
            title={lastOwner ? lastOwnerHint : undefined}
            onClick={() => role.mutate()}
          >
            {member.role === 'owner' ? 'Make member' : 'Make owner'}
          </button>
        )}
        {canRemove && (
          <button
            type="button"
            className={smallButtonClass}
            disabled={remove.isPending || lastOwner}
            title={lastOwner ? lastOwnerHint : undefined}
            onClick={() => {
              const question = self
                ? 'Leave this group? The games you logged stay in it. You need a new invite link to come back.'
                : `Remove ${name} from this group? The games they logged stay in it.`;
              if (window.confirm(question)) remove.mutate();
            }}
          >
            {self ? 'Leave' : 'Remove'}
          </button>
        )}
      </div>
      <FormError message={error} />
    </li>
  );
}

/** Admins add a user without an invite. They aren't asked; they can leave at any time. */
function AddMember({ group }: { group: GroupDetail }) {
  const refresh = useRefreshGroup(group.id);
  const users = useQuery({ queryKey: queryKeys.users, queryFn: fetchUsers });
  const [userId, setUserId] = useState('');
  const add = useMutation({
    mutationFn: () => addGroupMember(group.id, userId),
    onSuccess: async () => {
      setUserId('');
      await refresh();
    },
  });
  const inGroup = new Set(group.members.map((m) => m.userId));
  const candidates = (users.data ?? []).filter((u) => !inGroup.has(u.id));
  return (
    <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
      <h2 className="text-lg font-medium">Add a user (admin)</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">Adds them as a member without an invite link. They aren&apos;t asked first and can leave at any time.</p>
      <FormError message={users.error?.message ?? add.error?.message ?? null} />
      <div className="flex flex-wrap gap-3">
        <select className={`${inputClass} max-w-sm`} aria-label="User to add" value={userId} onChange={(e) => setUserId(e.target.value)}>
          <option value="">Pick a user…</option>
          {candidates.map((u) => (
            <option key={u.id} value={u.id}>
              {u.displayName ? `${u.displayName} (${u.email})` : u.email}
            </option>
          ))}
        </select>
        <button type="button" className={buttonClass} disabled={!userId || add.isPending} onClick={() => add.mutate()}>
          {add.isPending ? 'Adding…' : 'Add member'}
        </button>
      </div>
    </section>
  );
}

/** For members and admins: bring players in from another group, and spot games logged twice. */
function PlayersAndGames({ group, member }: { group: GroupDetail; member: boolean }) {
  return (
    <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
      <h2 className="text-lg font-medium">Players and games</h2>
      {member && (
        <p className="text-sm text-slate-600 dark:text-slate-400">
          Have the same people in a roster of your own?{' '}
          <Link to={`/groups/${group.id}/move-in`} className="text-indigo-600 hover:underline dark:text-indigo-400">
            Move players into this group
          </Link>{' '}
          and their games come along.
        </p>
      )}
      <h3 className="font-medium">Possible duplicate games</h3>
      <DuplicateGames groupId={group.id} showEmpty />
    </section>
  );
}

function Invites({ groupId }: { groupId: number }) {
  const queryClient = useQueryClient();
  const invites = useQuery({ queryKey: queryKeys.groupInvites(groupId), queryFn: () => fetchInvites(groupId) });
  const create = useMutation({
    mutationFn: () => createInvite(groupId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.groupInvites(groupId) }),
  });
  return (
    <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
      <h2 className="text-lg font-medium">Invite links</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Anyone with a link can join as a member for {INVITE_DAYS} days. Send it however you like; the app sends no email.
      </p>
      <FormError message={invites.error?.message ?? create.error?.message ?? null} />
      {invites.data && invites.data.length > 0 && (
        <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-800">
          {invites.data.map((i) => (
            <InviteRow key={i.token} groupId={groupId} invite={i} />
          ))}
        </ul>
      )}
      <button type="button" className={buttonClass} disabled={create.isPending} onClick={() => create.mutate()}>
        {create.isPending ? 'Creating…' : 'Create invite link'}
      </button>
    </section>
  );
}

function InviteRow({ groupId, invite }: { groupId: number; invite: GroupInvite }) {
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);
  const url = joinUrl(invite.token);
  const revoke = useMutation({
    mutationFn: () => revokeInvite(groupId, invite.token),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.groupInvites(groupId) }),
  });
  return (
    <li className="space-y-2 py-2">
      <input
        readOnly
        value={url}
        aria-label="Invite link"
        onFocus={(e) => e.currentTarget.select()}
        className="w-full rounded-md border border-slate-300 bg-slate-100 px-2 py-1 font-mono text-xs dark:border-slate-700 dark:bg-slate-900"
      />
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex-1 text-xs text-slate-500">
          Expires {dateTime(invite.expiresAt)}
          {invite.createdByName && ` · created by ${invite.createdByName}`}
        </span>
        <button
          type="button"
          className={smallButtonClass}
          onClick={() => {
            void navigator.clipboard.writeText(url).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 2000);
            });
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
        <button
          type="button"
          className={smallButtonClass}
          disabled={revoke.isPending}
          onClick={() => {
            if (window.confirm('Revoke this link? It stops working; people who already joined stay.')) revoke.mutate();
          }}
        >
          Revoke
        </button>
      </div>
      <FormError message={revoke.error?.message ?? null} />
    </li>
  );
}

function DeleteGroup({ group }: { group: GroupDetail }) {
  const { groups, roleIn } = useGroups();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const remove = useMutation({
    mutationFn: () => deleteGroup(group.id),
    onSuccess: async () => {
      await navigate('/account', { replace: true });
      queryClient.removeQueries({ queryKey: queryKeys.group(group.id) });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.groups }),
        queryClient.invalidateQueries({ queryKey: queryKeys.allPlayers }),
      ]);
    },
  });
  // The API refuses these too; this only explains why the button is off.
  const reason =
    group.games > 0
      ? `This group has ${group.games} ${group.games === 1 ? 'game' : 'games'}. Only a group with no games can be deleted, so move or delete its games first.`
      : roleIn(group.id) && groups.length === 1
        ? "This is your only group, so it can't be deleted."
        : null;
  return (
    <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
      <h2 className="text-lg font-medium">Delete group</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        {reason ?? 'Made this group by mistake? Deleting it also deletes its players, members and invite links. This cannot be undone.'}
      </p>
      <FormError message={remove.error?.message ?? null} />
      <button
        type="button"
        className="rounded-md border border-red-300 px-4 py-2 font-medium text-red-700 hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950"
        disabled={remove.isPending || reason !== null}
        onClick={() => {
          if (window.confirm(`Delete ${group.name}? Its players, members and invite links go with it. This cannot be undone.`)) remove.mutate();
        }}
      >
        {remove.isPending ? 'Deleting…' : 'Delete group'}
      </button>
    </section>
  );
}
