import { Hono, type Context } from "hono";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@/db/client";
import { users, workspaces } from "@/db/schema";
import { ApiError } from "@/errors";
import { requireUser } from "@/middleware/auth";
import { validate } from "@/middleware/validate";
import * as Schemas from "@/lib/schemas";
import {
  clearSessionCookie,
  readSessionToken,
  writeSessionCookie,
  type CookieOptions,
} from "@/lib/session-cookie";
import {
  createSession,
  deleteSession,
  findSession,
  listWorkspaceUsers,
  revokeAdminVerification,
  setSessionUser,
  toPublicUser,
  type Session,
} from "@/lib/sessions";
import type { AppEnv } from "@/types/app-env";
import type { AuthStatus, Workspace } from "@/types/responses";

const signupSchema = z.object({
  /** Unlocks the workspace (step 1 of logging in). */
  email: Schemas.email,
  password: Schemas.password,
  /** The admin's name and own password (step 2). */
  name: Schemas.name,
  userPassword: Schemas.password,
});

const credentials = { error: "errors.invalidCredentials" };

const loginSchema = z.object({
  email: z.string(credentials).transform((value) => value.toLowerCase()),
  password: z.string(credentials),
});

const userLoginSchema = z.object({
  userId: z.string(credentials),
  password: z.string(credentials),
});

const switchSchema = z.object({
  userId: z.string(credentials),
  /** The user's password; not needed once the admin's was entered on this device. */
  password: z.string(credentials).optional(),
});

const passwordSchema = z.object({
  current: z.string({ error: "errors.wrongPassword" }),
  next: Schemas.password,
});

const workspaceEmailSchema = z.object({
  /** The current workspace password, confirming the change. */
  password: z.string({ error: "errors.wrongPassword" }),
  email: Schemas.email,
});

/**
 * Logging in happens in two steps: unlock the workspace (`/auth/login`), then
 * pick a user and enter their password (`/auth/user-login`). The session lives
 * in an HttpOnly cookie. Once the admin's password has been entered in a
 * session, that device switches to any user without a password
 * (`/auth/switch`) until it logs out.
 */
export function createAuthRoutes(db: Db, cookie: CookieOptions) {
  async function statusOf(session: Session | null): Promise<AuthStatus> {
    if (!session) return { stage: "none" };
    const all = await listWorkspaceUsers(db, session.workspaceId);
    const user = all.find((u) => u.id === session.userId);
    if (user) {
      return {
        stage: "user",
        user: toPublicUser(user),
        adminVerified: isAdminVerified(session, user),
      };
    }
    return {
      stage: "workspace",
      users: all.map(({ id, name }) => ({ id, name })),
    };
  }

  /**
   * Whether the session switches users freely: the admin's password was
   * entered in it, or the admin is its user (sessions from before the flag
   * existed get it at their next switch).
   */
  const isAdminVerified = (
    session: Session,
    current: { role: string } | undefined,
  ) => session.adminVerified || current?.role === "admin";

  /** The workspace with this id; throws if the current workspace password is not `password`. */
  async function verifyWorkspacePassword(id: string, password: string) {
    const [workspace] = await db
      .select({ passwordHash: workspaces.passwordHash })
      .from(workspaces)
      .where(eq(workspaces.id, id));
    if (
      !workspace ||
      !(await Bun.password.verify(password, workspace.passwordHash))
    ) {
      throw new ApiError(400, "errors.wrongPassword");
    }
  }

  async function requireSession(c: Context): Promise<Session> {
    const session = await findSession(db, readSessionToken(c));
    if (!session) throw new ApiError(401, "errors.unauthorized");
    return session;
  }

  return (
    new Hono<AppEnv>()
      .get("/auth/status", async (c) =>
        c.json<AuthStatus>(
          await statusOf(await findSession(db, readSessionToken(c))),
        ),
      )
      // Creates a new workspace and its admin, and logs the admin in.
      .post("/auth/signup", validate("json", signupSchema), async (c) => {
        const body = c.req.valid("json");
        const [taken] = await db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(eq(workspaces.email, body.email));
        if (taken) throw new ApiError(409, "errors.emailTaken");

        const passwordHash = await Bun.password.hash(body.password);
        const userPasswordHash = await Bun.password.hash(body.userPassword);
        const admin = await db.transaction(async (tx) => {
          const [workspace] = await tx
            .insert(workspaces)
            .values({ email: body.email, passwordHash })
            .returning({ id: workspaces.id });
          // The admin stands apart and never belongs to a group.
          const [created] = await tx
            .insert(users)
            .values({
              workspaceId: workspace!.id,
              name: body.name,
              role: "admin",
              passwordHash: userPasswordHash,
            })
            .returning({
              id: users.id,
              workspaceId: users.workspaceId,
              name: users.name,
              role: users.role,
            });
          return created!;
        });
        const session = await createSession(db, {
          workspaceId: admin.workspaceId,
          userId: admin.id,
          adminVerified: true,
        });
        writeSessionCookie(c, session.token, cookie);
        return c.json<AuthStatus>({
          stage: "user",
          user: toPublicUser({ ...admin, groupIds: [], avatarVersion: null }),
          adminVerified: true,
        });
      })
      // Step 1: unlock the workspace.
      .post("/auth/login", validate("json", loginSchema), async (c) => {
        const { email, password } = c.req.valid("json");
        const [workspace] = await db
          .select({ id: workspaces.id, passwordHash: workspaces.passwordHash })
          .from(workspaces)
          .where(eq(workspaces.email, email));
        if (
          !workspace ||
          !(await Bun.password.verify(password, workspace.passwordHash))
        ) {
          throw new ApiError(401, "errors.invalidCredentials");
        }
        const session = await createSession(db, {
          workspaceId: workspace.id,
          userId: null,
        });
        writeSessionCookie(c, session.token, cookie);
        return c.json<AuthStatus>(await statusOf(session));
      })
      // Step 2: pick a user and enter their password.
      .post(
        "/auth/user-login",
        validate("json", userLoginSchema),
        async (c) => {
          const session = await requireSession(c);
          const { userId, password } = c.req.valid("json");
          const all = await listWorkspaceUsers(db, session.workspaceId);
          const user = all.find((u) => u.id === userId);
          if (
            !user ||
            !(await Bun.password.verify(password, user.passwordHash))
          ) {
            throw new ApiError(401, "errors.invalidCredentials");
          }
          const isAdmin = user.role === "admin";
          await setSessionUser(
            db,
            session.token,
            user.id,
            isAdmin ? { adminVerified: true } : {},
          );
          return c.json<AuthStatus>({
            stage: "user",
            user: toPublicUser(user),
            adminVerified: isAdmin || session.adminVerified,
          });
        },
      )
      // Switches to another user without going back to the login screen: with
      // their password, or without one once the admin's was entered here.
      .post("/auth/switch", validate("json", switchSchema), async (c) => {
        const session = await requireSession(c);
        if (!session.userId) throw new ApiError(401, "errors.unauthorized");
        const { userId, password } = c.req.valid("json");
        const all = await listWorkspaceUsers(db, session.workspaceId);
        const current = all.find((u) => u.id === session.userId);
        if (!current) throw new ApiError(401, "errors.unauthorized");
        const user = all.find((u) => u.id === userId);
        if (!user) throw new ApiError(401, "errors.invalidCredentials");
        const free = isAdminVerified(session, current);
        if (!free) {
          if (
            password === undefined ||
            !(await Bun.password.verify(password, user.passwordHash))
          ) {
            throw new ApiError(401, "errors.invalidCredentials");
          }
        }
        // Free switching stays; switching to the admin with their password starts it.
        const adminVerified = free || user.role === "admin";
        await setSessionUser(
          db,
          session.token,
          user.id,
          adminVerified ? { adminVerified: true } : {},
        );
        return c.json<AuthStatus>({
          stage: "user",
          user: toPublicUser(user),
          adminVerified,
        });
      })
      // Back to picking a user; the workspace stays unlocked.
      .post("/auth/switch-user", async (c) => {
        const session = await requireSession(c);
        await setSessionUser(db, session.token, null);
        return c.json<AuthStatus>(await statusOf({ ...session, userId: null }));
      })
      .post("/auth/logout", async (c) => {
        const session = await findSession(db, readSessionToken(c));
        if (session) await deleteSession(db, session.token);
        clearSessionCookie(c, cookie);
        return c.json<AuthStatus>({ stage: "none" });
      })
      // Any user can change their own password.
      .post(
        "/auth/password",
        requireUser(db),
        validate("json", passwordSchema),
        async (c) => {
          const { current, next } = c.req.valid("json");
          const user = c.var.user;
          if (!(await Bun.password.verify(current, user.passwordHash))) {
            throw new ApiError(400, "errors.wrongPassword");
          }
          await db
            .update(users)
            .set({ passwordHash: await Bun.password.hash(next) })
            .where(eq(users.id, user.id));
          // A new admin password: other devices have to be given it again.
          if (user.role === "admin") {
            await revokeAdminVerification(
              db,
              user.workspaceId,
              c.var.session.token,
            );
          }
          return c.body(null, 204);
        },
      )
      // The workspace's login email, for every user.
      .get("/auth/workspace", requireUser(db), async (c) => {
        const [workspace] = await db
          .select({ email: workspaces.email })
          .from(workspaces)
          .where(eq(workspaces.id, c.var.user.workspaceId));
        if (!workspace) throw new ApiError(401, "errors.unauthorized");
        return c.json<Workspace>(workspace);
      })
      // The admin changes the workspace's login email.
      .put(
        "/auth/workspace/email",
        requireUser(db, { admin: true }),
        validate("json", workspaceEmailSchema),
        async (c) => {
          const { password, email } = c.req.valid("json");
          const { workspaceId } = c.var.user;
          await verifyWorkspacePassword(workspaceId, password);
          const [taken] = await db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.email, email));
          if (taken && taken.id !== workspaceId) {
            throw new ApiError(409, "errors.emailTaken");
          }
          await db
            .update(workspaces)
            .set({ email })
            .where(eq(workspaces.id, workspaceId));
          return c.json<Workspace>({ email });
        },
      )
      // The admin changes the workspace's login password.
      .post(
        "/auth/workspace/password",
        requireUser(db, { admin: true }),
        validate("json", passwordSchema),
        async (c) => {
          const { current, next } = c.req.valid("json");
          const { workspaceId } = c.var.user;
          await verifyWorkspacePassword(workspaceId, current);
          await db
            .update(workspaces)
            .set({ passwordHash: await Bun.password.hash(next) })
            .where(eq(workspaces.id, workspaceId));
          return c.body(null, 204);
        },
      )
  );
}
