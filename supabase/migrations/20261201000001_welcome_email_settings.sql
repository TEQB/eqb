-- Configurable onboarding (welcome) email sent after student account creation.
-- welcome_email_html, when set, is used as the full email HTML (placeholders
-- {{name}}, {{full_name}}, {{email}}, {{login_url}} are substituted).
-- Otherwise welcome_email_body is rendered as simple text inside the branded
-- EQB template, with the login CTA and conditional notices appended.

ALTER TABLE platform_settings
  ADD COLUMN IF NOT EXISTS welcome_email_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS welcome_email_subject text,
  ADD COLUMN IF NOT EXISTS welcome_email_body text,
  ADD COLUMN IF NOT EXISTS welcome_email_html text;

UPDATE platform_settings
SET welcome_email_subject = 'Welcome to EQB — Community Past Questions'
WHERE welcome_email_subject IS NULL;
