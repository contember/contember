import { MigrationBuilder } from '@contember/database-migrations'
import { TenantMigrationArgs } from './types.js'
import { createCredentials } from './tenantCredentials.js'

export default async function(builder: MigrationBuilder, args: TenantMigrationArgs) {
	builder.sql(`
CREATE TYPE "auth_log_type" AS ENUM (
    'login',
    'create_session_token',
    'idp_login',
    'password_reset_init',
    'password_reset',
    'password_change',
    'email_change',
    '2fa_disable',
    '2fa_enable',
    'passwordless_login_init',
    'passwordless_login_exchange',
    'passwordless_login',
    'person_disable',
    'session_revoked_by_user',
    'forced_sign_out',
    'global_role_grant',
    'global_role_revoke',
    'project_membership_create',
    'project_membership_update',
    'project_membership_remove',
    'api_key_create',
    'api_key_disable',
    'idp_create',
    'idp_update',
    'idp_disable',
    'idp_enable',
    'project_create',
    'project_update',
    'project_secret_change',
    'mail_template_change',
    'tenant_config_change',
    'person_invite',
    'backup_code_generated',
    'backup_code_used',
    'backup_code_regenerated',
    'email_otp_sent',
    'mfa_enrollment_required',
    'mfa_reset',
    'session_expired_idle',
    'session_policy_applied',
    'auth_policy_change',
    'email_verify_init',
    'email_verify_complete',
    'email_change_init',
    'email_change_complete',
    'idp_session_revalidated',
    'idp_session_revoked',
    'idp_session_revalidation_failed',
    'unusual_login_detected',
    'step_up_required',
    'idp_logout_initiated',
    'idp_backchannel_logout',
    'idp_role_mapped',
    'idp_role_mapping_failed',
    'person_enable',
    'custom_role_change',
    'sign_out',
    'workload_auth_success',
    'workload_auth_failure',
    'workload_identity_apply',
    'workload_identity_disable',
    'idp_disconnect'
);
CREATE TYPE "config_policy" AS ENUM (
    'always',
    'never',
    'optIn',
    'optOut'
);
CREATE TYPE "config_singleton" AS ENUM (
    'singleton'
);
CREATE TYPE "person_token_type" AS ENUM (
    'password_reset',
    'passwordless',
    'mfa_email_otp',
    'email_verification',
    'email_change'
);
CREATE FUNCTION "project_deleted"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
	PERFORM pg_notify('project_updated', old.id::text);
	RETURN NULL;
END;
$$;
CREATE FUNCTION "project_secret_updated"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
	UPDATE project SET updated_at = 'now' WHERE id = COALESCE(new.project_id, old.project_id);
	PERFORM pg_notify('project_updated', COALESCE(new.project_id, old.project_id)::TEXT);
	RETURN NULL;
END;
$$;
CREATE FUNCTION "project_updated"() RETURNS "trigger"
    LANGUAGE "plpgsql"
    AS $$
BEGIN
	NEW.updated_at = 'now';
	PERFORM pg_notify('project_updated', new.id::text);
	RETURN new;
END;
$$;
CREATE TABLE "api_key" (
    "id" "uuid" NOT NULL,
    "token_hash" "text" NOT NULL,
    "type" "text" NOT NULL,
    "identity_id" "uuid" NOT NULL,
    "expires_at" timestamp with time zone,
    "created_at" timestamp with time zone NOT NULL,
    "expiration" integer,
    "disabled_at" timestamp with time zone,
    "last_ip" "inet",
    "last_user_agent" "text",
    "last_used_at" timestamp with time zone,
    "created_ip" "inet",
    "created_user_agent" "text",
    "trust_forwarded_info" boolean DEFAULT false NOT NULL,
    "issued_at" timestamp with time zone,
    "idle_timeout" interval,
    "max_expires_at" timestamp with time zone
);
CREATE TABLE "auth_policy" (
    "id" "uuid" NOT NULL,
    "scope" "text" NOT NULL,
    "project_id" "uuid",
    "roles" "text"[] NOT NULL,
    "mfa_required" boolean,
    "token_expiration" interval,
    "idle_timeout" interval,
    "remember_me_allowed" boolean,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "grace_duration" interval
);
CREATE TABLE "config" (
    "id" "config_singleton" DEFAULT 'singleton'::"config_singleton" NOT NULL,
    "passwordless_enabled" "config_policy" DEFAULT 'never'::"config_policy" NOT NULL,
    "passwordless_url" "text",
    "passwordless_expiration" interval DEFAULT '00:05:00'::interval NOT NULL,
    "password_min_length" integer DEFAULT 8 NOT NULL,
    "password_require_uppercase" integer DEFAULT 1 NOT NULL,
    "password_require_lowercase" integer DEFAULT 1 NOT NULL,
    "password_require_digit" integer DEFAULT 1 NOT NULL,
    "password_require_special" integer DEFAULT 0 NOT NULL,
    "password_pattern" "text",
    "password_check_blacklist" boolean DEFAULT true NOT NULL,
    "login_base_backoff" interval DEFAULT '00:00:01'::interval NOT NULL,
    "login_max_backoff" interval DEFAULT '00:01:00'::interval NOT NULL,
    "login_attempt_window" interval DEFAULT '00:05:00'::interval NOT NULL,
    "login_reveal_user_exits" boolean DEFAULT true NOT NULL,
    "login_default_token_expiration" interval DEFAULT '00:30:00'::interval NOT NULL,
    "login_max_token_expiration" interval DEFAULT '6 mons'::interval,
    "password_check_hibp" boolean DEFAULT false NOT NULL,
    "captcha_provider" "text",
    "captcha_secret" "bytea",
    "captcha_secret_version" integer,
    "captcha_threshold" double precision,
    "rate_limit_sign_up_per_ip_limit" integer DEFAULT 0 NOT NULL,
    "rate_limit_sign_up_per_ip_window" interval DEFAULT '01:00:00'::interval NOT NULL,
    "rate_limit_login_per_ip_limit" integer DEFAULT 0 NOT NULL,
    "rate_limit_login_per_ip_window" interval DEFAULT '01:00:00'::interval NOT NULL,
    "rate_limit_password_reset_per_ip_limit" integer DEFAULT 0 NOT NULL,
    "rate_limit_password_reset_per_ip_window" interval DEFAULT '01:00:00'::interval NOT NULL,
    "rate_limit_passwordless_init_per_ip_limit" integer DEFAULT 0 NOT NULL,
    "rate_limit_passwordless_init_per_ip_window" interval DEFAULT '01:00:00'::interval NOT NULL,
    "login_reveal_login_method" boolean DEFAULT true NOT NULL,
    "login_mfa_grace_duration" interval DEFAULT '00:00:00'::interval NOT NULL,
    "rate_limit_email_otp_per_person_limit" integer DEFAULT 10 NOT NULL,
    "rate_limit_email_otp_per_person_window" interval DEFAULT '00:10:00'::interval NOT NULL,
    "signup_require_email_verification" boolean DEFAULT false NOT NULL,
    "require_email_change_verification" boolean DEFAULT false NOT NULL,
    "rate_limit_email_verification_per_ip_limit" integer DEFAULT 0 NOT NULL,
    "rate_limit_email_verification_per_ip_window" interval DEFAULT '01:00:00'::interval NOT NULL,
    "captcha_protect_sign_up" boolean DEFAULT true NOT NULL,
    "captcha_protect_password_reset" boolean DEFAULT true NOT NULL,
    "captcha_protect_passwordless_init" boolean DEFAULT true NOT NULL,
    "captcha_protect_email_verification" boolean DEFAULT false NOT NULL,
    "login_anomaly_detection_enabled" boolean DEFAULT false NOT NULL,
    "login_anomaly_history_size" integer DEFAULT 10 NOT NULL,
    "login_anomaly_email_threshold" integer DEFAULT 1 NOT NULL,
    "login_anomaly_step_up_threshold" integer DEFAULT 3 NOT NULL,
    "panel_global_roles" "text"[] DEFAULT '{super_admin,project_admin}'::"text"[] NOT NULL,
    "panel_project_roles" "text"[] DEFAULT '{admin}'::"text"[] NOT NULL,
    "password_revoke_sessions_on_change" boolean DEFAULT false NOT NULL,
    "email_change_require_reauthentication" boolean DEFAULT false NOT NULL,
    "login_mfa_change_require_reauthentication" boolean DEFAULT false NOT NULL,
    "login_anomaly_missing_signal_is_new" boolean DEFAULT false NOT NULL,
    "passwordless_uniform_response" boolean DEFAULT false NOT NULL,
    CONSTRAINT "config_captcha_complete" CHECK ((("captcha_provider" IS NULL) OR (("captcha_secret" IS NOT NULL) AND ("captcha_secret_version" IS NOT NULL)))),
    CONSTRAINT "config_captcha_provider_check" CHECK ((("captcha_provider" IS NULL) OR ("captcha_provider" = ANY (ARRAY['turnstile'::"text", 'hcaptcha'::"text", 'recaptchaV3'::"text"]))))
);
CREATE TABLE "custom_role" (
    "id" "uuid" NOT NULL,
    "slug" "text" NOT NULL,
    "description" "text",
    "grants" "jsonb" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    CONSTRAINT "custom_role_grants_check" CHECK (("jsonb_typeof"("grants") = 'array'::"text"))
);
CREATE TABLE "identity" (
    "id" "uuid" NOT NULL,
    "parent_id" "uuid",
    "roles" "jsonb" NOT NULL,
    "description" "text",
    "created_at" timestamp with time zone NOT NULL
);
CREATE TABLE "identity_provider" (
    "id" "uuid" NOT NULL,
    "slug" "text" NOT NULL,
    "type" "text" NOT NULL,
    "configuration" "jsonb" NOT NULL,
    "disabled_at" timestamp with time zone,
    "auto_sign_up" boolean DEFAULT false NOT NULL,
    "exclusive" boolean DEFAULT false,
    "init_returns_config" boolean DEFAULT false NOT NULL,
    "require_verified_email" boolean DEFAULT false NOT NULL,
    "assume_email_verified" boolean DEFAULT false NOT NULL,
    "disable_local_authentication" boolean DEFAULT false NOT NULL
);
CREATE TABLE "idp_session" (
    "id" "uuid" NOT NULL,
    "api_key_id" "uuid" NOT NULL,
    "identity_provider_id" "uuid" NOT NULL,
    "idp_session_id" "text",
    "tokens" "bytea",
    "tokens_version" integer,
    "idp_expires_at" timestamp with time zone,
    "token_obtained_at" timestamp with time zone,
    "last_validated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);
CREATE TABLE "mail_template" (
    "id" "uuid" NOT NULL,
    "project_id" "uuid",
    "mail_type" "text" NOT NULL,
    "variant" "text" NOT NULL,
    "subject" "text" NOT NULL,
    "content" "text" NOT NULL,
    "use_layout" boolean NOT NULL,
    "reply_to" "text",
    "trusted" boolean DEFAULT false NOT NULL
);
CREATE TABLE "person" (
    "id" "uuid" NOT NULL,
    "email" "text",
    "password_hash" "text",
    "identity_id" "uuid" NOT NULL,
    "name" "text",
    "idp_only" boolean DEFAULT false NOT NULL,
    "disabled_at" timestamp with time zone,
    "passwordless_enabled" boolean,
    "mfa_grace_until" timestamp with time zone,
    "email_verified_at" timestamp with time zone,
    "email_verification_required" boolean DEFAULT false NOT NULL,
    CONSTRAINT "idp_only_no_email" CHECK ((("idp_only" = false) OR (("idp_only" = true) AND ("email" IS NULL))))
);
CREATE TABLE "person_auth_log" (
    "id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "invoked_by_id" "uuid",
    "person_id" "uuid",
    "person_token_id" "uuid",
    "person_input_identifier" "text",
    "type" "auth_log_type" NOT NULL,
    "success" boolean NOT NULL,
    "error_code" "text",
    "error_message" "text",
    "ip_address" "inet",
    "user_agent" "text",
    "identity_provider_id" "uuid",
    "metadata" "jsonb",
    "target_person_id" "uuid",
    "event_data" "jsonb",
    "geo_country" "text",
    "device_fingerprint" "text",
    "trust_id" "uuid",
    "token_ref" "text"
);
CREATE TABLE "person_backup_code" (
    "id" "uuid" NOT NULL,
    "person_id" "uuid" NOT NULL,
    "code_hash" "text" NOT NULL,
    "used_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL
);
CREATE TABLE "person_identity_provider" (
    "id" "uuid" NOT NULL,
    "person_id" "uuid" NOT NULL,
    "identity_provider_id" "uuid" NOT NULL,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "external_identifier" "text" NOT NULL
);
CREATE TABLE "person_mfa" (
    "person_id" "uuid" NOT NULL,
    "totp_secret" "bytea",
    "totp_secret_version" integer,
    "totp_activated_at" timestamp with time zone,
    "totp_pending_secret" "bytea",
    "totp_pending_version" integer,
    "totp_pending_created_at" timestamp with time zone,
    "email_otp_enabled" boolean DEFAULT false NOT NULL,
    "totp_last_counter" bigint
);
CREATE TABLE "person_token" (
    "id" "uuid" NOT NULL,
    "token_hash" "text" NOT NULL,
    "person_id" "uuid" NOT NULL,
    "expires_at" timestamp with time zone NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    "used_at" timestamp with time zone,
    "type" "person_token_type" DEFAULT 'password_reset'::"person_token_type" NOT NULL,
    "otp_hash" "text",
    "otp_attempts" integer DEFAULT 0 NOT NULL,
    "meta" "jsonb"
);
CREATE TABLE "project" (
    "id" "uuid" NOT NULL,
    "name" "text" NOT NULL,
    "slug" "text" NOT NULL,
    "config" "jsonb" DEFAULT '{}'::"jsonb" NOT NULL,
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL
);
CREATE TABLE "project_membership" (
    "id" "uuid" NOT NULL,
    "project_id" "uuid" NOT NULL,
    "identity_id" "uuid" NOT NULL,
    "role" "text" NOT NULL
);
CREATE TABLE "project_membership_variable" (
    "id" "uuid" NOT NULL,
    "membership_id" "uuid" NOT NULL,
    "variable" "text" NOT NULL,
    "value" "jsonb" NOT NULL
);
CREATE TABLE "project_secret" (
    "id" "uuid" NOT NULL,
    "project_id" "uuid" NOT NULL,
    "key" "text" NOT NULL,
    "created_at" timestamp with time zone NOT NULL,
    "updated_at" timestamp with time zone NOT NULL,
    "value" "bytea" NOT NULL,
    "version" smallint NOT NULL
);
CREATE TABLE "rate_limit_event" (
    "id" "uuid" NOT NULL,
    "scope" "text" NOT NULL,
    "key_hash" "bytea" NOT NULL,
    "occurred_at" timestamp with time zone DEFAULT "now"() NOT NULL
);
CREATE TABLE "workload_identity_assume_rule" (
    "id" "uuid" NOT NULL,
    "trust_id" "uuid" NOT NULL,
    "membership_id" "uuid" NOT NULL,
    "rule" "jsonb" NOT NULL
);
CREATE TABLE "workload_identity_trust" (
    "id" "uuid" NOT NULL,
    "slug" "text" NOT NULL,
    "identity_id" "uuid" NOT NULL,
    "issuer" "text" NOT NULL,
    "audience" "text" NOT NULL,
    "jwks_uri" "text",
    "signing_algs" "text"[] NOT NULL,
    "accepted_typ" "text"[] NOT NULL,
    "accept_audience_array" boolean DEFAULT false NOT NULL,
    "require_dpop" boolean DEFAULT false NOT NULL,
    "conditions" "jsonb" NOT NULL,
    "anchor_claims" "text"[] NOT NULL,
    "audit_claims" "text"[] DEFAULT '{}'::"text"[] NOT NULL,
    "max_token_lifetime_seconds" integer NOT NULL,
    "tokens_valid_after" timestamp with time zone DEFAULT "now"() NOT NULL,
    "trust_forwarded_info" boolean DEFAULT false NOT NULL,
    "disabled_at" timestamp with time zone,
    "created_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "created_by" "uuid",
    "updated_at" timestamp with time zone DEFAULT "now"() NOT NULL,
    "revision" integer DEFAULT 1 NOT NULL,
    CONSTRAINT "workload_identity_trust_anchor_claims_check" CHECK ((("cardinality"("anchor_claims") >= 1) AND ("cardinality"("anchor_claims") <= 10))),
    CONSTRAINT "workload_identity_trust_audit_claims_check" CHECK (("cardinality"("audit_claims") <= 10)),
    CONSTRAINT "workload_identity_trust_max_token_lifetime_seconds_check" CHECK ((("max_token_lifetime_seconds" > 0) AND ("max_token_lifetime_seconds" <= 86400)))
);
ALTER TABLE ONLY "api_key"
    ADD CONSTRAINT "api_key_id" PRIMARY KEY ("id");
ALTER TABLE ONLY "auth_policy"
    ADD CONSTRAINT "auth_policy_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "config"
    ADD CONSTRAINT "config_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "custom_role"
    ADD CONSTRAINT "custom_role_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "custom_role"
    ADD CONSTRAINT "custom_role_slug_key" UNIQUE ("slug");
ALTER TABLE ONLY "person"
    ADD CONSTRAINT "email_unique" UNIQUE ("email");
ALTER TABLE ONLY "identity"
    ADD CONSTRAINT "identity_id" PRIMARY KEY ("id");
ALTER TABLE ONLY "identity_provider"
    ADD CONSTRAINT "identity_provider_id" PRIMARY KEY ("id");
ALTER TABLE ONLY "identity_provider"
    ADD CONSTRAINT "identity_provider_slug_key" UNIQUE ("slug");
ALTER TABLE ONLY "idp_session"
    ADD CONSTRAINT "idp_session_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "mail_template"
    ADD CONSTRAINT "mail_template_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "person_backup_code"
    ADD CONSTRAINT "person_backup_code_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "person"
    ADD CONSTRAINT "person_id" PRIMARY KEY ("id");
ALTER TABLE ONLY "person"
    ADD CONSTRAINT "person_identity_id_key" UNIQUE ("identity_id");
ALTER TABLE ONLY "person_identity_provider"
    ADD CONSTRAINT "person_identity_provider_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "person_mfa"
    ADD CONSTRAINT "person_mfa_pkey" PRIMARY KEY ("person_id");
ALTER TABLE ONLY "person_token"
    ADD CONSTRAINT "person_password_reset_id" PRIMARY KEY ("id");
ALTER TABLE ONLY "project"
    ADD CONSTRAINT "project_id" PRIMARY KEY ("id");
ALTER TABLE ONLY "project_membership"
    ADD CONSTRAINT "project_membership_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "project_membership_variable"
    ADD CONSTRAINT "project_membership_variable_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "project_membership_variable"
    ADD CONSTRAINT "project_membership_variable_unique" UNIQUE ("membership_id", "variable");
ALTER TABLE ONLY "project_secret"
    ADD CONSTRAINT "project_secret_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "rate_limit_event"
    ADD CONSTRAINT "rate_limit_event_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "workload_identity_assume_rule"
    ADD CONSTRAINT "workload_identity_assume_rule_membership_id_key" UNIQUE ("membership_id");
ALTER TABLE ONLY "workload_identity_assume_rule"
    ADD CONSTRAINT "workload_identity_assume_rule_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "workload_identity_trust"
    ADD CONSTRAINT "workload_identity_trust_identity_id_key" UNIQUE ("identity_id");
ALTER TABLE ONLY "workload_identity_trust"
    ADD CONSTRAINT "workload_identity_trust_pkey" PRIMARY KEY ("id");
ALTER TABLE ONLY "workload_identity_trust"
    ADD CONSTRAINT "workload_identity_trust_slug_key" UNIQUE ("slug");
CREATE INDEX "api_key_identity_id" ON "api_key" USING "btree" ("identity_id");
CREATE UNIQUE INDEX "api_key_token_hash" ON "api_key" USING "btree" ("token_hash");
CREATE INDEX "auth_policy_project_id_idx" ON "auth_policy" USING "btree" ("project_id");
CREATE INDEX "identity_parent_id" ON "identity" USING "btree" ("parent_id");
CREATE UNIQUE INDEX "idp_session_api_key_id" ON "idp_session" USING "btree" ("api_key_id");
CREATE INDEX "idp_session_sid" ON "idp_session" USING "btree" ("identity_provider_id", "idp_session_id");
CREATE UNIQUE INDEX "mail_template_identifier" ON "mail_template" USING "btree" ("project_id", "mail_type", "variant") WHERE ("project_id" IS NOT NULL);
CREATE UNIQUE INDEX "mail_template_identifier_global" ON "mail_template" USING "btree" ("mail_type", "variant") WHERE ("project_id" IS NULL);
CREATE INDEX "mail_template_project_index" ON "mail_template" USING "btree" ("project_id");
CREATE INDEX "person_auth_log_created_at_id_idx" ON "person_auth_log" USING "btree" ("created_at" DESC, "id" DESC);
CREATE INDEX "person_auth_log_person_id_created_at_idx" ON "person_auth_log" USING "btree" ("person_id", "created_at" DESC);
CREATE INDEX "person_auth_log_person_input_identifier_created_at_idx" ON "person_auth_log" USING "btree" ("person_input_identifier", "created_at" DESC) WHERE (("type" = 'login'::"auth_log_type") AND ("success" = false));
CREATE INDEX "person_auth_log_target_person_id_created_at_idx" ON "person_auth_log" USING "btree" ("target_person_id", "created_at" DESC);
CREATE UNIQUE INDEX "person_auth_log_workload_token_ref_idx" ON "person_auth_log" USING "btree" ("trust_id", "token_ref") WHERE ("success" AND ("token_ref" IS NOT NULL));
CREATE INDEX "person_backup_code_person_id_idx" ON "person_backup_code" USING "btree" ("person_id");
CREATE INDEX "person_identity_id" ON "person" USING "btree" ("identity_id");
CREATE UNIQUE INDEX "person_identity_provider_identifier" ON "person_identity_provider" USING "btree" ("identity_provider_id", "external_identifier");
CREATE INDEX "person_identity_provider_person_id" ON "person_identity_provider" USING "btree" ("person_id");
CREATE UNIQUE INDEX "person_password_reset_token" ON "person_token" USING "btree" ("token_hash");
CREATE INDEX "project_alias" ON "project" USING "gin" ((("config" -> 'alias'::"text")));
CREATE INDEX "project_membership_identity_index" ON "project_membership" USING "btree" ("identity_id");
CREATE UNIQUE INDEX "project_membership_unique" ON "project_membership" USING "btree" ("project_id", "identity_id", "role");
CREATE INDEX "project_secret_project_index" ON "project_secret" USING "btree" ("project_id");
CREATE UNIQUE INDEX "project_secret_unique" ON "project_secret" USING "btree" ("project_id", "key");
CREATE UNIQUE INDEX "project_slug" ON "project" USING "btree" ("slug");
CREATE INDEX "rate_limit_event_lookup" ON "rate_limit_event" USING "btree" ("scope", "key_hash", "occurred_at" DESC);
CREATE INDEX "rate_limit_event_occurred_at_brin" ON "rate_limit_event" USING "brin" ("occurred_at");
CREATE INDEX "workload_identity_assume_rule_trust_id_idx" ON "workload_identity_assume_rule" USING "btree" ("trust_id");
CREATE UNIQUE INDEX "workload_identity_trust_enabled_issuer_audience_idx" ON "workload_identity_trust" USING "btree" ("issuer", "audience") WHERE ("disabled_at" IS NULL);
CREATE TRIGGER "project_deleted" AFTER DELETE ON "project" FOR EACH ROW EXECUTE FUNCTION "project_deleted"();
CREATE TRIGGER "project_secret_updated" AFTER INSERT OR DELETE OR UPDATE ON "project_secret" FOR EACH ROW EXECUTE FUNCTION "project_secret_updated"();
CREATE TRIGGER "project_updated" BEFORE INSERT OR UPDATE OF "name", "slug", "config" ON "project" FOR EACH ROW EXECUTE FUNCTION "project_updated"();
ALTER TABLE ONLY "api_key"
    ADD CONSTRAINT "api_key_identity_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "identity"("id");
ALTER TABLE ONLY "auth_policy"
    ADD CONSTRAINT "auth_policy_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "identity"
    ADD CONSTRAINT "identity_parent_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "identity"("id");
ALTER TABLE ONLY "idp_session"
    ADD CONSTRAINT "idp_session_api_key" FOREIGN KEY ("api_key_id") REFERENCES "api_key"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "idp_session"
    ADD CONSTRAINT "idp_session_idp" FOREIGN KEY ("identity_provider_id") REFERENCES "identity_provider"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "mail_template"
    ADD CONSTRAINT "mail_template_project" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_identity_provider_id_fkey" FOREIGN KEY ("identity_provider_id") REFERENCES "identity_provider"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_invoked_by_id_fkey" FOREIGN KEY ("invoked_by_id") REFERENCES "identity"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "person"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_person_token_id_fkey" FOREIGN KEY ("person_token_id") REFERENCES "person_token"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_target_person_id_fkey" FOREIGN KEY ("target_person_id") REFERENCES "person"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "person_auth_log"
    ADD CONSTRAINT "person_auth_log_trust_id_fkey" FOREIGN KEY ("trust_id") REFERENCES "workload_identity_trust"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "person_backup_code"
    ADD CONSTRAINT "person_backup_code_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "person"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "person"
    ADD CONSTRAINT "person_identity_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "identity"("id");
ALTER TABLE ONLY "person_identity_provider"
    ADD CONSTRAINT "person_identity_provider_idp" FOREIGN KEY ("identity_provider_id") REFERENCES "identity_provider"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "person_identity_provider"
    ADD CONSTRAINT "person_identity_provider_person" FOREIGN KEY ("person_id") REFERENCES "person"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "person_mfa"
    ADD CONSTRAINT "person_mfa_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "person"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "person_token"
    ADD CONSTRAINT "person_password_reset_person" FOREIGN KEY ("person_id") REFERENCES "person"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "project_membership"
    ADD CONSTRAINT "project_membership_identity" FOREIGN KEY ("identity_id") REFERENCES "identity"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "project_membership"
    ADD CONSTRAINT "project_membership_project" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "project_membership_variable"
    ADD CONSTRAINT "project_membership_variable_membership" FOREIGN KEY ("membership_id") REFERENCES "project_membership"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "project_secret"
    ADD CONSTRAINT "project_secret_project" FOREIGN KEY ("project_id") REFERENCES "project"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "workload_identity_assume_rule"
    ADD CONSTRAINT "workload_identity_assume_rule_membership_id_fkey" FOREIGN KEY ("membership_id") REFERENCES "project_membership"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "workload_identity_assume_rule"
    ADD CONSTRAINT "workload_identity_assume_rule_trust_id_fkey" FOREIGN KEY ("trust_id") REFERENCES "workload_identity_trust"("id") ON DELETE CASCADE;
ALTER TABLE ONLY "workload_identity_trust"
    ADD CONSTRAINT "workload_identity_trust_created_by_fkey" FOREIGN KEY ("created_by") REFERENCES "identity"("id") ON DELETE SET NULL;
ALTER TABLE ONLY "workload_identity_trust"
    ADD CONSTRAINT "workload_identity_trust_identity_id_fkey" FOREIGN KEY ("identity_id") REFERENCES "identity"("id") ON DELETE RESTRICT;
INSERT INTO "config" (id)
VALUES (DEFAULT);

DO LANGUAGE plpgsql
$$
	BEGIN
		EXECUTE FORMAT('ALTER FUNCTION project_secret_updated() SET SEARCH_PATH = %s', QUOTE_IDENT(CURRENT_SCHEMA()));
	END
$$;
`)

	await createCredentials(builder, args)
}
