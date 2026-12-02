import { NextResponse } from "next/server";
import { createServiceClient } from "@/lib/supabase/service";
import { checkDbRateLimit } from "@/lib/utils";
import { createAccountSchema } from "@/lib/validations";
import { validatePassword } from "@/lib/password";
import { logger } from "@/lib/logger";
import { withAuthRetry, serializeAuthError, isTransientAuthError } from "@/lib/supabase/admin-retry";
import { sendEmail } from "@/lib/mailer";
import { renderWelcomeEmail } from "@/lib/email-templates";

export async function POST(req: Request) {
  const start = Date.now();
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    req.headers.get("x-real-ip") ||
    "unknown";

  try {
    const body = await req.json();
    const parsed = createAccountSchema.safeParse(body);
    if (!parsed.success) {
      logger.warn({ event: "account.create.invalid_input", message: "Invalid account creation input", ip });
      return NextResponse.json({ error: "Email and password required" }, { status: 400 });
    }
    const { email, password } = parsed.data;

    const rateKey = `create-account:${ip}:${email.toLowerCase()}`;
    if (!(await checkDbRateLimit(rateKey, 5, 60_000))) {
      logger.warn({ event: "account.create.rate_limited", message: "Account creation rate limit hit", ip, email });
      return NextResponse.json(
        { error: "Too many account creation attempts. Please wait before trying again." },
        { status: 429 },
      );
    }

    const supabase = createServiceClient();

    const { data: reg, error: regError } = await supabase
      .from("pending_registrations")
      .select("*")
      .eq("email", email)
      .single();

    if (regError) {
      logger.error({ event: "account.create.reg_fetch_error", message: "Failed to fetch pending registration", ip, email, error: regError.message });
      return NextResponse.json({ error: "Failed to fetch registration data" }, { status: 500 });
    }

    if (!reg) {
      logger.warn({ event: "account.create.no_pending", message: "No pending registration found", ip, email });
      return NextResponse.json({ error: "No pending registration" }, { status: 400 });
    }

    // Open registration: configured levels may use any email + no matric.
    const { data: settingsRow } = await supabase
      .from("platform_settings")
      .select("*")
      .single();
    const platformSettings = settingsRow as unknown as {
      open_registration_levels: number[] | null;
      welcome_email_enabled: boolean | null;
      welcome_email_subject: string | null;
      welcome_email_body: string | null;
      welcome_email_html: string | null;
    } | null;
    const openRegistrationLevels = platformSettings?.open_registration_levels ?? [];
    const isOpenRegistration =
      reg.current_level != null && openRegistrationLevels.includes(reg.current_level);

    if (!isOpenRegistration) {
      const allowedDomain = process.env.NEXT_PUBLIC_UNIVERSITY_EMAIL_DOMAIN;
      if (allowedDomain && !email.toLowerCase().endsWith(allowedDomain)) {
        logger.warn({ event: "account.create.invalid_input", message: "Invalid registration input", ip, email });
        return NextResponse.json({ error: "Invalid registration details" }, { status: 400 });
      }
    }

    const passwordCheck = validatePassword(password, {
      email,
      matricNumber: reg.matric_number || undefined,
    });
    if (!passwordCheck.valid) {
      logger.warn({ event: "account.create.weak_password", message: "Password does not meet strength requirements", ip, email });
      return NextResponse.json({ error: passwordCheck.error }, { status: 400 });
    }

    // Check for duplicate email in auth.users
    const { data: createUsersData, error: createUsersError } = await supabase.auth.admin.listUsers();
    if (!createUsersError && createUsersData?.users) {
      const dupEmail = createUsersData.users.find(
        (u) => u.email?.toLowerCase() === email.toLowerCase(),
      );
      if (dupEmail) {
        logger.warn({ event: "account.create.duplicate_email", message: "Email already registered", ip, email });
        return NextResponse.json({ error: "This email is already registered." }, { status: 409 });
      }
    }

    if (reg.matric_number && reg.matric_number.trim()) {
      const { data: existingProfile } = await supabase
        .from("profiles")
        .select("id")
        .eq("matric_number", reg.matric_number.trim().toUpperCase())
        .maybeSingle();

      if (existingProfile) {
        logger.warn({ event: "account.create.duplicate_matric", message: "Matric number already registered", ip, email, metadata: { matricNumber: reg.matric_number } });
        return NextResponse.json({ error: "This matric number is already registered." }, { status: 409 });
      }
    }

    const { data: userData, error: createError } = await withAuthRetry(() =>
      supabase.auth.admin.createUser({
        email,
        password,
        email_confirm: true, // email ownership already verified via OTP earlier in registration
        user_metadata: {
          full_name: reg.full_name,
          matric_number: reg.matric_number,
          programme_id: reg.programme_id,
          current_level: reg.current_level,
        },
      })
    );

    if (createError) {
      logger.error({ 
        event: "account.create.failed", 
        message: "Failed to create account via Supabase admin", 
        ip, 
        email, 
        error: createError.message,
        metadata: { 
          email,
          hasPassword: !!password,
          metadataFields: Object.keys(reg),
          supabaseError: serializeAuthError(createError)
        }
      });
      
      if (isTransientAuthError(createError)) {
        return NextResponse.json({ 
          error: "Our authentication provider is temporarily unavailable. Please try again in a few minutes." 
        }, { status: 503 });
      }
      
      return NextResponse.json({ error: "Failed to create account" }, { status: 500 });
    }

    await supabase.from("pending_registrations").delete().eq("email", email);

    // Send welcome email (non-blocking). Content is configurable by admins via
    // platform_settings; falls back to the built-in default template.
    const siteUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.URL || process.env.VERCEL_URL || "";
    const loginUrl = siteUrl ? `${siteUrl}/login` : "#";

    try {
      const welcome = renderWelcomeEmail({
        config: {
          enabled: platformSettings?.welcome_email_enabled ?? true,
          subject: platformSettings?.welcome_email_subject ?? null,
          body: platformSettings?.welcome_email_body ?? null,
          html: platformSettings?.welcome_email_html ?? null,
        },
        name: reg.full_name || email,
        email,
        loginUrl,
        hasMatric: !!(reg.matric_number && reg.matric_number.trim()),
      });
      if (welcome) {
        await sendEmail(email, welcome.subject, welcome.html);
      }
    } catch {
      logger.warn({ event: "account.create.welcome_email_failed", message: "Failed to send welcome email", ip, email });
    }

    logger.info({ event: "account.create.success", message: "Account created", ip, email, durationMs: Date.now() - start });
    return NextResponse.json({ success: true });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error({ event: "account.create.error", message: "Unexpected error", ip, error: msg, durationMs: Date.now() - start });
    return NextResponse.json({ error: "Internal error" }, { status: 500 });
  }
}
