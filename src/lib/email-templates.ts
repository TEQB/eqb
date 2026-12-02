const BRAND = {
  crimson: "#7A1030",
  gold: "#D4A017",
  cream: "#FAF7F4",
  darkText: "#1a1a1a",
  mutedText: "#666666",
};

function baseTemplate(content: string, footer?: string): string {
  return [
    "<!DOCTYPE html>",
    "<html lang=\"en\">",
    "<head>",
    "  <meta charset=\"UTF-8\" />",
    "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\" />",
    "  <title>EQB</title>",
    "</head>",
    "<body style=\"margin:0;padding:0;background-color:" + BRAND.cream + ";font-family:'Helvetica Neue',Helvetica,Arial,sans-serif;\">",
    "  <table width=\"100%\" cellpadding=\"0\" cellspacing=\"0\" style=\"background-color:" + BRAND.cream + ";padding:40px 16px;\">",
    "    <tr>",
    "      <td align=\"center\">",
    "        <table width=\"100%\" style=\"max-width:480px;background-color:#ffffff;border-radius:12px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.08);\">",
    "          <tr>",
    "            <td style=\"background-color:" + BRAND.crimson + ";padding:28px 32px;text-align:center;\">",
    "              <h1 style=\"margin:0;font-size:28px;font-weight:800;color:#ffffff;letter-spacing:-0.5px;\">EQB</h1>",
    "              <p style=\"margin:6px 0 0;font-size:12px;color:rgba(255,255,255,0.7);letter-spacing:2px;text-transform:uppercase;\">Past Questions Platform</p>",
    "            </td>",
    "          </tr>",
    "          <tr>",
    "            <td style=\"background-color:" + BRAND.gold + ";height:4px;\"></td>",
    "          </tr>",
    "          <tr>",
    "            <td style=\"padding:36px 32px 32px;\">",
    "              " + content,
    "            </td>",
    "          </tr>",
    "          <tr>",
    "            <td style=\"background-color:" + BRAND.cream + ";padding:20px 32px;text-align:center;border-top:1px solid #eee;\">",
    "              " + (footer || "<p style=\"margin:0;font-size:12px;color:" + BRAND.mutedText + ";line-height:1.6;\">This is an automated message from EQB. Please do not reply directly to this email.</p>"),
    "            </td>",
    "          </tr>",
    "        </table>",
    "      </td>",
    "    </tr>",
    "  </table>",
    "</body>",
    "</html>",
  ].join("");
}

function escapeHtml(value: string): string {
  const LT = String.fromCharCode(60);
  const GT = String.fromCharCode(62);
  const AMP = String.fromCharCode(38);
  const QUOT = String.fromCharCode(34);
  const APOS = String.fromCharCode(39);
  return value.replace(/&/g, AMP).replace(/</g, LT).replace(/>/g, GT).replace(/"/g, QUOT).replace(/'/g, APOS);
}

export function otpTemplate(otp: string): { subject: string; html: string } {
  const content = [
    '<p style="margin:0 0 8px;font-size:14px;color:' + BRAND.mutedText + ';">Your sign-in code is:</p>',
    '<div style="background-color:' + BRAND.cream + ';border-radius:10px;padding:20px;text-align:center;margin:24px 0;">',
    '  <span style="font-size:36px;font-weight:800;color:' + BRAND.crimson + ';letter-spacing:12px;">' + otp + '</span>',
    "</div>",
    '<p style="margin:0;font-size:13px;color:' + BRAND.mutedText + ';line-height:1.6;">This code expires in <strong>10 minutes</strong>. If you didn\'t request this, you can safely ignore this email.</p>',
  ].join("");
  return { subject: "Your EQB sign-in code", html: baseTemplate(content) };
}

export function welcomeTemplate(name: string): { subject: string; html: string } {
  const cta = process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3000";
  const content = [
    '<h2 style="margin:0 0 12px;font-size:22px;font-weight:700;color:' + BRAND.darkText + ';">Welcome to EQB' + (name ? ", " + escapeHtml(name) : "") + "!</h2>",
    '<p style="margin:0 0 20px;font-size:15px;color:' + BRAND.mutedText + ';line-height:1.65;">Your account has been created successfully. You can now access past questions, submit solutions, and rate community content on the EQB platform.</p>',
    '<div style="text-align:center;margin:28px 0;">',
    '  <a href="' + cta + '" style="display:inline-block;background-color:' + BRAND.crimson + ';color:#ffffff;font-size:15px;font-weight:600;padding:13px 32px;border-radius:8px;text-decoration:none;">Get Started</a>',
    "</div>",
    '<p style="margin:0;font-size:13px;color:' + BRAND.mutedText + ';line-height:1.6;">If you have any questions, feel free to reach out to the support team.</p>',
  ].join("");
  const footer = '<p style="margin:0;font-size:12px;color:' + BRAND.mutedText + ';line-height:1.6;">&#169; ' + new Date().getFullYear() + " EQB &#183; Past Questions Platform</p>";
  return { subject: "Welcome to EQB \u2014 Your account is ready!", html: baseTemplate(content, footer) };
}

export type WelcomeEmailConfig = {
  enabled: boolean;
  subject: string | null;
  body: string | null;
  html: string | null;
};

export const DEFAULT_WELCOME_SUBJECT = "Welcome to EQB — Community Past Questions";

const DEFAULT_WELCOME_BODY = [
  "Hi {{name}},",
  "",
  "Your account has been successfully created using {{email}}. You can now log in and start exploring past questions uploaded by students across your programme and beyond.",
  "",
  "EQB is a community-based platform created by students for students. All past questions, solutions, and content are uploaded and maintained by the student community — it works best when everyone contributes.",
  "",
  "Here's how it works:",
  "- Upload past questions — share what you have so others can benefit. This also keeps your account active.",
  "- Read & learn — browse questions from your programme and others.",
  "- Upload solutions — help fellow students by sharing your answers and explanations.",
  "- Rate solutions — upvote or downvote so the best answers rise to the top.",
  "- Flag inappropriate content — help keep the platform clean.",
  "- Browse all programmes — access past questions from every programme, not just your own.",
].join("\n");

function substituteWelcomePlaceholders(
  text: string,
  vars: { name: string; email: string; loginUrl: string },
): string {
  return text
    .replaceAll("{{name}}", vars.name)
    .replaceAll("{{full_name}}", vars.name)
    .replaceAll("{{email}}", vars.email)
    .replaceAll("{{login_url}}", vars.loginUrl);
}

function renderSimpleBody(body: string): string {
  return body
    .split(/\n\n+/)
    .map((p) => `<p style="margin:0 0 16px;font-size:15px;color:${BRAND.mutedText};line-height:1.65;">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`)
    .join("");
}

export function renderWelcomeEmail(opts: {
  config: WelcomeEmailConfig;
  name: string;
  email: string;
  loginUrl: string;
  hasMatric: boolean;
}): { subject: string; html: string } | null {
  const { config, name, email, loginUrl, hasMatric } = opts;
  if (!config.enabled) return null;

  const vars = { name, email, loginUrl };
  const subject = substituteWelcomePlaceholders(
    config.subject?.trim() || DEFAULT_WELCOME_SUBJECT,
    vars,
  );

  const customHtml = config.html?.trim();
  if (customHtml) {
    return { subject, html: substituteWelcomePlaceholders(customHtml, vars) };
  }

  const bodyText = config.body?.trim() || DEFAULT_WELCOME_BODY;
  const extras: string[] = [];
  if (!hasMatric) {
    extras.push(
      '<div style="margin:20px 0;padding:16px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:8px"><p style="margin:0;font-size:13px;color:#1e40af;line-height:1.6;"><strong>Update your details later:</strong> You signed up without a matric number. When you receive your matric number and official university email, please update them in your profile so your account stays linked to your record.</p></div>',
    );
  }
  extras.push(
    '<div style="margin:20px 0;padding:16px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px"><p style="margin:0;font-size:13px;color:#991b1b;line-height:1.6;"><strong>Account lockout policy:</strong> To keep EQB active and growing, students who do not upload any past questions within the required period may have their accounts <strong>temporarily locked</strong>. Once locked, you will lose access until you upload a question. This is how we ensure everyone contributes to the community.</p></div>',
    '<div style="text-align:center;margin:28px 0;"><a href="' + loginUrl + '" style="display:inline-block;background-color:' + BRAND.crimson + ';color:#ffffff;font-size:15px;font-weight:600;padding:13px 32px;border-radius:8px;text-decoration:none;">Log in to EQB</a></div>',
    '<p style="margin:0;font-size:13px;color:' + BRAND.mutedText + ';line-height:1.6;">If you have any questions, send us feedback through the app. Welcome aboard!</p>',
    '<p style="margin:4px 0 0;font-size:13px;color:' + BRAND.mutedText + ';line-height:1.6;">— The EQB Team</p>',
  );

  const content = renderSimpleBody(substituteWelcomePlaceholders(bodyText, vars)) + extras.join("");
  const footer = '<p style="margin:0;font-size:12px;color:' + BRAND.mutedText + ';line-height:1.6;">&#169; ' + new Date().getFullYear() + " EQB &#183; Past Questions Platform</p>";
  return { subject, html: baseTemplate(content, footer) };
}

export function passwordResetOtpTemplate(otp: string, isAdmin = false): { subject: string; html: string } {
  const role = isAdmin ? "admin" : "student";
  const content = [
    '<h2 style="margin:0 0 12px;font-size:22px;font-weight:700;color:' + BRAND.darkText + ';">Password Reset Request</h2>',
    '<p style="margin:0 0 8px;font-size:14px;color:' + BRAND.mutedText + ';">Use the code below to reset the password for your EQB <strong>' + role + '</strong> account:</p>',
    '<div style="background-color:' + BRAND.cream + ';border-radius:10px;padding:20px;text-align:center;margin:24px 0;">',
    '  <span style="font-size:36px;font-weight:800;color:' + BRAND.crimson + ';letter-spacing:12px;">' + otp + '</span>',
    "</div>",
    '<p style="margin:0;font-size:13px;color:' + BRAND.mutedText + ';line-height:1.6;">This code expires in <strong>10 minutes</strong>. If you didn\'t request this, you can safely ignore this email.</p>',
  ].join("");
  return {
    subject: isAdmin ? "Reset your EQB admin password" : "Reset your EQB password",
    html: baseTemplate(content),
  };
}

export function feedbackTemplate(
  studentName: string,
  programmeName: string,
  message: string,
): { subject: string; html: string } {
  const escapedStudent = escapeHtml(studentName);
  const escapedProgramme = escapeHtml(programmeName);
  const escapedMessage = escapeHtml(message).replace(/\n/g, "<br/>");
  const content = [
    '<h2 style="margin:0 0 16px;font-size:22px;font-weight:700;color:' + BRAND.darkText + ';">New EQB Student Feedback</h2>',
    '<table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:20px;">',
    "  <tr>",
    '    <td style="padding:8px 0;border-bottom:1px solid #eee;">',
    '      <strong style="color:' + BRAND.darkText + ';font-size:13px;">Student</strong>',
    "    </td>",
    '    <td style="padding:8px 0;border-bottom:1px solid #eee; text-align:right;color:' + BRAND.mutedText + ';font-size:14px;">' + escapedStudent + "</td>",
    "  </tr>",
    "  <tr>",
    '    <td style="padding:8px 0;border-bottom:1px solid #eee;">',
    '      <strong style="color:' + BRAND.darkText + ';font-size:13px;">Programme</strong>',
    "    </td>",
    '    <td style="padding:8px 0;border-bottom:1px solid #eee; text-align:right;color:' + BRAND.mutedText + ';font-size:14px;">' + escapedProgramme + "</td>",
    "  </tr>",
    "  <tr>",
    '    <td style="padding:8px 0;">',
    '      <strong style="color:' + BRAND.darkText + ';font-size:13px;">Submitted</strong>',
    "    </td>",
    '    <td style="padding:8px 0; text-align:right;color:' + BRAND.mutedText + ';font-size:14px;">' + new Date().toLocaleString() + "</td>",
    "  </tr>",
    "</table>",
    '<div style="background-color:' + BRAND.cream + ';border-radius:8px;padding:16px 20px;margin-top:16px;">',
    '<p style="margin:0;font-size:14px;color:' + BRAND.darkText + ';line-height:1.7;white-space:pre-wrap;">' + escapedMessage + "</p>",
    "</div>",
  ].join("");
  return { subject: "New EQB student feedback", html: baseTemplate(content) };
}