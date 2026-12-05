import { zodResolver } from '@hookform/resolvers/zod';
import { GROUP_NAME_MAX, groupBodySchema, type GroupBody } from '@mecatol/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import { Link, useNavigate } from 'react-router';
import { createGroup } from '../api.js';
import { queryKeys } from '../queries.js';
import { selectGroup, useGroups } from '../useGroups.js';
import { buttonClass, Field, FormError } from './form.js';

/** The groups you're in, with a form to start a new one. For the account page. */
export function MyGroups() {
  const { groups, selected, error } = useGroups();
  return (
    <section className="space-y-3 border-t border-slate-200 pt-6 dark:border-slate-800">
      <h2 className="text-lg font-medium">My groups</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        A group shares its players and games among its members. To bring friends in, open a group and create an invite link.
      </p>
      <FormError message={error?.message ?? null} />
      <ul className="divide-y divide-slate-200 text-sm dark:divide-slate-800">
        {groups.map((g) => (
          <li key={g.id} className="flex items-center gap-3 py-2">
            <Link to={`/groups/${g.id}`} className="flex-1 font-medium hover:underline">
              {g.name}
            </Link>
            <span className="text-xs text-slate-500">{[g.id === selected?.id && groups.length > 1 && 'selected', g.role].filter(Boolean).join(' · ')}</span>
          </li>
        ))}
      </ul>
      <NewGroupForm />
    </section>
  );
}

function NewGroupForm() {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const form = useForm<GroupBody>({ resolver: zodResolver(groupBodySchema), defaultValues: { name: '' } });
  const create = useMutation({
    mutationFn: createGroup,
    onSuccess: async (group) => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.groups });
      selectGroup(group.id);
      await navigate(`/groups/${group.id}`);
    },
  });
  return (
    <form onSubmit={form.handleSubmit((v) => create.mutate(v))} className="space-y-3" noValidate>
      <Field label="New group" placeholder="Thursday night games" maxLength={GROUP_NAME_MAX} error={form.formState.errors.name?.message} {...form.register('name')} />
      <FormError message={create.error?.message ?? null} />
      <button type="submit" className={buttonClass} disabled={create.isPending}>
        {create.isPending ? 'Creating…' : 'Create group'}
      </button>
    </form>
  );
}
