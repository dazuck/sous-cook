CREATE TABLE "kitchen_google_doc_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kitchen_id" uuid NOT NULL,
	"doc_id" text NOT NULL,
	"doc_title" text,
	"auth_mode" text NOT NULL,
	"encrypted_access_token" text,
	"encrypted_refresh_token" text,
	"token_expires_at" timestamp with time zone,
	"connected_email" text,
	"last_synced_at" timestamp with time zone,
	"last_sync_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "kitchen_google_doc_links_kitchen_id_unique" UNIQUE("kitchen_id"),
	CONSTRAINT "kitchen_google_doc_links_doc_id_check" CHECK ("kitchen_google_doc_links"."doc_id" ~ '^[A-Za-z0-9_-]{10,128}$'),
	CONSTRAINT "kitchen_google_doc_links_auth_mode_check" CHECK ("kitchen_google_doc_links"."auth_mode" IN ('service-account', 'oauth'))
);
--> statement-breakpoint
ALTER TABLE "kitchen_google_doc_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kitchen_google_doc_links" ADD CONSTRAINT "kitchen_google_doc_links_kitchen_id_kitchens_id_fk" FOREIGN KEY ("kitchen_id") REFERENCES "public"."kitchens"("id") ON DELETE cascade ON UPDATE no action;