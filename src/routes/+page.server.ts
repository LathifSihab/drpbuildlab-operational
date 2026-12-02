import { fail } from '@sveltejs/kit';
import { and, desc, eq, gte, ilike, isNotNull, isNull, lt, or } from 'drizzle-orm';
import { PLATFORMS, PROJECT_PHASES } from '#lib/schemas/project.ts';
import { requireRole } from '#lib/server/auth/users.ts';
import { auditLog, clients, projects, users } from '#lib/server/db/schema.ts';
import { canDeleteProjects, canEditProjects } from '#lib/server/projects.ts';
import { triggerTask } from '#lib/server/trigger.ts';
import type { Actions, PageServerLoad } from './$types';

/** The value if it is one of `options`, else `''` (no filter). */
function oneOf<T extends string>(value: string | null, options: readonly T[]): T | '' {
	return options.includes(value as T) ? (value as T) : '';
}

/** A `YYYY-MM-DD` date from a date input, else `''` (no filter). */
function isoDay(value: string | null): string {
	return value && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value))
		? value
		: '';
}

export const load: PageServerLoad = async ({ locals, url }) => {
	const q = (url.searchParams.get('q') ?? '').trim().slice(0, 100);
	// Only admins can see deleted projects (to restore them).
	const showDeleted =
		url.searchParams.get('deleted') === '1' && canDeleteProjects(locals.user.role);
	const pattern = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
	const phase = oneOf(url.searchParams.get('phase'), PROJECT_PHASES);
	const platform = oneOf(url.searchParams.get('platform'), PLATFORMS);
	// "Updated" range, whole days in UTC (the table shows UTC times too).
	const from = isoDay(url.searchParams.get('from'));
	const to = isoDay(url.searchParams.get('to'));
	const toEnd = to ? new Date(Date.parse(to) + 86_400_000) : null;

	const [projectRows, taskRuns] = await Promise.all([
		locals.db
			.select({
				id: projects.id,
				title: projects.title,
				phase: projects.phase,
				platform: projects.platform,
				client: clients.name,
				picName: users.name,
				picEmail: users.email,
				updatedAt: projects.updatedAt,
				deletedAt: projects.deletedAt
			})
			.from(projects)
			.leftJoin(clients, eq(projects.clientId, clients.id))
			.leftJoin(users, eq(projects.picId, users.id))
			.where(
				and(
					showDeleted ? isNotNull(projects.deletedAt) : isNull(projects.deletedAt),
					q ? or(ilike(projects.title, pattern), ilike(clients.name, pattern)) : undefined,
					phase ? eq(projects.phase, phase) : undefined,
					platform ? eq(projects.platform, platform) : undefined,
					from ? gte(projects.updatedAt, new Date(from)) : undefined,
					toEnd ? lt(projects.updatedAt, toEnd) : undefined
				)
			)
			.orderBy(desc(projects.updatedAt))
			.limit(200),
		locals.db
			.select({ id: auditLog.id, at: auditLog.at, actor: auditLog.actor, diff: auditLog.diff })
			.from(auditLog)
			.where(eq(auditLog.action, 'hello_world'))
			.orderBy(desc(auditLog.at))
			.limit(5)
	]);
	return {
		projects: projectRows,
		taskRuns,
		q,
		filters: { phase, platform, from, to },
		phases: PROJECT_PHASES,
		platforms: PLATFORMS,
		showDeleted,
		canCreate: canEditProjects(locals.user.role),
		canSeeDeleted: canDeleteProjects(locals.user.role),
		canRunTasks: locals.user.role === 'admin' || locals.user.role === 'dev'
	};
};

export const actions: Actions = {
	helloWorld: async ({ locals }) => {
		const user = requireRole(locals.user, ['admin', 'dev']);
		try {
			const run = await triggerTask('hello-world', { requestedBy: user.email });
			return { triggeredRunId: run.id };
		} catch (e) {
			console.error('trigger hello-world failed:', (e as Error).message);
			return fail(502, {
				error: 'Could not start the task. Check TRIGGER_SECRET_KEY and the Trigger.dev project.'
			});
		}
	}
};
