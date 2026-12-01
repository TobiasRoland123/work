import { withStatusAttribution } from './statusAttribution';
import { visibleStatusCondition } from '@/lib/status/visible';
import { Status } from '@/db/types';
import { db } from '@/db';
import {
  users,
  status,
  users_organisation_roles,
  organisation_roles,
  users_business_phone_numbers,
  business_phone_numbers,
  organisations,
} from '@/db/schema';
import { and, inArray, eq } from 'drizzle-orm';
import { statusService } from './statusService';
import { copenhagenDate, resolvePresenceStatus } from '@/lib/status/active';
import { resolveWorkWeek } from '@/lib/status/week';
import { overviewStatusCondition, overviewStatusWindow } from './overviewStatusWindow';

export const userService = {
  // GET METHODS
  async getUserByEmail(email: string) {
    const userArr = await db.select().from(users).where(eq(users.email, email)).limit(1);
    const user = userArr[0];
    if (!user) return null;

    // Fetch organisation roles for this user
    let organisation = null;
    if (user.organisationId !== null && user.organisationId !== undefined) {
      [organisation] = await db
        .select({ id: organisations.id, organisationName: organisations.organisationName })
        .from(organisations)
        .where(eq(organisations.id, user.organisationId))
        .limit(1);
    }

    // Fetch latest status row for this user
    const latestStatus = await statusService.getActiveStatusByUserUserId(user.userId);

    // Fetch all organisation roles for this user
    const roles = await db
      .select({ role: organisation_roles.role_name })
      .from(users_organisation_roles)
      .leftJoin(
        organisation_roles,
        eq(users_organisation_roles.organisationRoleId, organisation_roles.id)
      )
      .where(eq(users_organisation_roles.userId, user.userId));

    // Fetch business phone numbers for this user
    const businessPhones = await db
      .select({ businessPhoneNumber: business_phone_numbers.businessPhoneNumber })
      .from(users_business_phone_numbers)
      .leftJoin(
        business_phone_numbers,
        eq(users_business_phone_numbers.businessPhoneNumberId, business_phone_numbers.id)
      )
      .where(eq(users_business_phone_numbers.userId, user.userId));

    const businessPhoneNumber = businessPhones[0]?.businessPhoneNumber ?? null;

    const result = {
      ...user,
      status: latestStatus ?? null,
      organisationRoles: roles
        .map((r) => r.role)
        .filter((role): role is string => typeof role === 'string'),
      businessPhoneNumber,
      organisation: organisation?.organisationName ?? null,
    };
    return result;
  },

  async getUserById(id: string) {
    const userArr = await db.select().from(users).where(eq(users.userId, id)).limit(1);
    const user = userArr[0];
    if (!user) return null;

    const [organisationRows, latestStatus, roles, businessPhones] = await Promise.all([
      user.organisationId !== null && user.organisationId !== undefined
        ? db
            .select({ id: organisations.id, organisationName: organisations.organisationName })
            .from(organisations)
            .where(eq(organisations.id, user.organisationId))
            .limit(1)
        : Promise.resolve([]),
      statusService.getActiveStatusByUserUserId(user.userId),
      db
        .select({ role: organisation_roles.role_name })
        .from(users_organisation_roles)
        .leftJoin(
          organisation_roles,
          eq(users_organisation_roles.organisationRoleId, organisation_roles.id)
        )
        .where(eq(users_organisation_roles.userId, user.userId)),
      db
        .select({ businessPhoneNumber: business_phone_numbers.businessPhoneNumber })
        .from(users_business_phone_numbers)
        .leftJoin(
          business_phone_numbers,
          eq(users_business_phone_numbers.businessPhoneNumberId, business_phone_numbers.id)
        )
        .where(eq(users_business_phone_numbers.userId, user.userId)),
    ]);
    const organisation = organisationRows[0];

    const businessPhoneNumber = businessPhones[0]?.businessPhoneNumber ?? null;

    const result = {
      ...user,
      status: latestStatus ?? null,
      organisationRoles: roles
        .map((r) => r.role)
        .filter((role): role is string => typeof role === 'string'),
      businessPhoneNumber,
      organisation: organisation?.organisationName ?? null,
    };

    return result;
  },

  async getAllUsers(sortByStatus: boolean = true, weekDays?: readonly string[]) {
    const now = new Date();
    const today = copenhagenDate(now);
    const window = overviewStatusWindow(weekDays ?? [], now);
    // 1. Fetch all users
    const usersList = await db
      .select()
      .from(users)
      .where(eq(users.slackDeactivated, false))
      .orderBy(users.firstName, users.lastName);

    if (usersList.length === 0) return [];

    // 2. Gather all userIds and organisationIds
    const userIds = usersList.map((u) => u.userId);
    const organisationIds = usersList
      .map((u) => u.organisationId)
      .filter((id): id is number => typeof id === 'number');

    const [organisationsList, rolesList, phonesList, statusesList] = await Promise.all([
      organisationIds.length
        ? db
            .select({ id: organisations.id, organisationName: organisations.organisationName })
            .from(organisations)
            .where(inArray(organisations.id, organisationIds))
        : Promise.resolve([]),
      db
        .select({
          userId: users_organisation_roles.userId,
          role: organisation_roles.role_name,
        })
        .from(users_organisation_roles)
        .leftJoin(
          organisation_roles,
          eq(users_organisation_roles.organisationRoleId, organisation_roles.id)
        )
        .where(inArray(users_organisation_roles.userId, userIds)),
      db
        .select({
          userId: users_business_phone_numbers.userId,
          businessPhoneNumber: business_phone_numbers.businessPhoneNumber,
        })
        .from(users_business_phone_numbers)
        .leftJoin(
          business_phone_numbers,
          eq(users_business_phone_numbers.businessPhoneNumberId, business_phone_numbers.id)
        )
        .where(inArray(users_business_phone_numbers.userId, userIds)),
      db
        .select()
        .from(status)
        .where(
          and(
            inArray(status.userID, userIds),
            overviewStatusCondition(window),
            visibleStatusCondition()
          )
        ),
    ]);
    const orgMap = new Map(organisationsList.map((o) => [o.id, o.organisationName]));

    const rolesMap = new Map<string, string[]>();
    for (const { userId, role } of rolesList) {
      if (!rolesMap.has(userId)) rolesMap.set(userId, []);
      if (role) rolesMap.get(userId)!.push(role);
    }

    const phoneMap = new Map<string, string>();
    for (const { userId, businessPhoneNumber } of phonesList) {
      if (businessPhoneNumber && !phoneMap.has(userId)) {
        phoneMap.set(userId, businessPhoneNumber);
      }
    }

    const statusMap = new Map<string, Status[]>();
    for (const s of await withStatusAttribution(statusesList)) {
      const userStatuses = statusMap.get(s.userID) ?? [];
      userStatuses.push(s);
      statusMap.set(s.userID, userStatuses);
    }

    // 7. Assemble the final result
    const usersWithExtras = usersList.map((user) => {
      const statuses = statusMap.get(user.userId) ?? [];
      const week = weekDays ? resolveWorkWeek(statuses, user.userId, weekDays, now) : undefined;
      const todayCell = week?.find((day) => day.date === today);
      return {
        ...user,
        status: todayCell ? todayCell.status : resolvePresenceStatus(statuses, user.userId, now),
        ...(week && { week }),
        organisationRoles: rolesMap.get(user.userId) ?? [],
        businessPhoneNumber: phoneMap.get(user.userId) ?? null,
        organisation: user.organisationId ? (orgMap.get(user.organisationId) ?? null) : null,
      };
    });

    if (sortByStatus) {
      usersWithExtras.sort((a, b) => {
        if (a.status && !b.status) return -1;
        if (!a.status && b.status) return 1;
        return 0;
      });
    }

    return usersWithExtras;
  },
};
