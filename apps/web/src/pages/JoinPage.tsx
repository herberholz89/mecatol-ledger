import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams } from 'react-router';
import { acceptInvite, ApiError, fetchInvitePreview } from '../api.js';
import { buttonClass, FormError } from '../components/form.js';
import { queryKeys } from '../queries.js';
import { selectGroup, useGroups } from '../useGroups.js';
import { useMe } from '../useMe.js';

/** `/join/:token`: what an invite link is for, and a Join button (after signing in). */
export function JoinPage() {
  const token = useParams().token ?? '';
  const me = useMe();
  const { roleIn } = useGroups();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const preview = useQuery({ queryKey: queryKeys.invite(token), queryFn: () => fetchInvitePreview(token), retry: false });
  const join = useMutation({
    mutationFn: () => acceptInvite(token),
    onSuccess: async (group) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.groups });
      selectGroup(group.id);
      await navigate(`/groups/${group.id}`, { replace: true });
    },
  });

  if (preview.isPending || me.isPending) return <p>Loading…</p>;
  if (preview.isError) {
    const gone = preview.error instanceof ApiError && (preview.error.status === 404 || preview.error.status === 410);
    return (
      <section className="max-w-md space-y-4">
        <h1 className="text-2xl font-semibold">Invite link</h1>
        <FormError
          message={gone ? "This invite link has expired, was revoked, or doesn't exist. Ask the group's owner for a new one." : preview.error.message}
        />
      </section>
    );
  }

  const invite = preview.data;
  const already = !!roleIn(invite.groupId);
  return (
    <section className="max-w-md space-y-4">
      <h1 className="text-2xl font-semibold">Join {invite.groupName}</h1>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        {invite.memberCount} {invite.memberCount === 1 ? 'member' : 'members'}. Members log games with the group&apos;s players, and every
        game counts for everyone in it.
      </p>
      {!me.data ? (
        <Link to={`/signin?next=${encodeURIComponent(`/join/${token}`)}`} className={`${buttonClass} inline-block`}>
          Sign in to join
        </Link>
      ) : already ? (
        <p className="text-sm">
          You&apos;re already in this group.{' '}
          <Link to={`/groups/${invite.groupId}`} className="text-indigo-600 hover:underline dark:text-indigo-400">
            Open it
          </Link>
        </p>
      ) : (
        <>
          <FormError message={join.error?.message ?? null} />
          <button type="button" className={buttonClass} disabled={join.isPending} onClick={() => join.mutate()}>
            {join.isPending ? 'Joining…' : 'Join'}
          </button>
        </>
      )}
    </section>
  );
}
