using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Noe.Data.Migrations;

/// <inheritdoc />
public partial class InitialCreate : Migration
{
    /// <inheritdoc />
    protected override void Up(MigrationBuilder migrationBuilder)
    {
        migrationBuilder.CreateTable(
            name: "app_sessions",
            columns: table => new
            {
                session_id = table.Column<string>(type: "TEXT", nullable: false),
                token_hash = table.Column<byte[]>(type: "BLOB", nullable: false),
                user_id = table.Column<string>(type: "TEXT", nullable: false),
                device_id = table.Column<string>(type: "TEXT", nullable: false),
                ua_digest = table.Column<string>(type: "TEXT", nullable: false),
                mesh_peer_ref = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                last_seen_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                step_up_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_app_sessions", x => x.session_id);
                table.CheckConstraint("ck_app_sessions_token_hash", "length(token_hash) = 32");
            });

        migrationBuilder.CreateTable(
            name: "approval_records",
            columns: table => new
            {
                approval_id = table.Column<string>(type: "TEXT", nullable: false),
                round_key = table.Column<string>(type: "TEXT", nullable: true),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                subject_kind = table.Column<string>(type: "TEXT", nullable: false),
                subject_ref = table.Column<string>(type: "TEXT", nullable: false),
                decision = table.Column<string>(type: "TEXT", nullable: false),
                approved_by_user_id = table.Column<string>(type: "TEXT", nullable: false),
                comment = table.Column<string>(type: "TEXT", nullable: true),
                subject_digest = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                decided_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_approval_records", x => x.approval_id);
            });

        migrationBuilder.CreateTable(
            name: "attachment_manifests",
            columns: table => new
            {
                attachment_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                run_id = table.Column<string>(type: "TEXT", nullable: true),
                content_digest = table.Column<string>(type: "TEXT", nullable: false),
                cas_path = table.Column<string>(type: "TEXT", nullable: false),
                media_type = table.Column<string>(type: "TEXT", nullable: false),
                size_bytes = table.Column<long>(type: "INTEGER", nullable: false),
                file_name = table.Column<string>(type: "TEXT", nullable: true),
                created_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_attachment_manifests", x => x.attachment_id);
            });

        migrationBuilder.CreateTable(
            name: "audit_log",
            columns: table => new
            {
                audit_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                actor_user_id = table.Column<string>(type: "TEXT", nullable: true),
                run_as_user_id = table.Column<string>(type: "TEXT", nullable: true),
                run_as_policy = table.Column<string>(type: "TEXT", nullable: false),
                grant_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                action = table.Column<string>(type: "TEXT", nullable: false),
                target_kind = table.Column<string>(type: "TEXT", nullable: false),
                target_id = table.Column<string>(type: "TEXT", nullable: false),
                details_digest = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_audit_log", x => x.audit_id);
                table.CheckConstraint("ck_audit_log_run_as_policy", "run_as_policy IN ('actor', 'bot_default', 'explicit_grant')");
            });

        migrationBuilder.CreateTable(
            name: "authority_log",
            columns: table => new
            {
                log_index = table.Column<long>(type: "INTEGER", nullable: false),
                term = table.Column<long>(type: "INTEGER", nullable: false),
                authority_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                command_id = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                payload_digest = table.Column<string>(type: "TEXT", nullable: false),
                payload_json = table.Column<string>(type: "TEXT", nullable: false),
                owner_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                owner_peer_id = table.Column<string>(type: "TEXT", nullable: true),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: true),
                committed_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_authority_log", x => x.log_index);
            });

        migrationBuilder.CreateTable(
            name: "authority_terms",
            columns: table => new
            {
                term = table.Column<long>(type: "INTEGER", nullable: false),
                mode = table.Column<string>(type: "TEXT", nullable: false),
                authority_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                start_log_index = table.Column<long>(type: "INTEGER", nullable: false),
                reason = table.Column<string>(type: "TEXT", nullable: false),
                step_up_request_id = table.Column<string>(type: "TEXT", nullable: true),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                ended_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_authority_terms", x => x.term);
                table.CheckConstraint("ck_authority_terms_mode", "mode IN ('anchor_authoritative', 'quorum')");
                table.CheckConstraint("ck_authority_terms_reason", "reason IN ('bootstrap', 'transfer', 'recover', 'election')");
            });

        migrationBuilder.CreateTable(
            name: "backup_manifests",
            columns: table => new
            {
                manifest_id = table.Column<string>(type: "TEXT", nullable: false),
                peer_id = table.Column<string>(type: "TEXT", nullable: false),
                incarnation = table.Column<long>(type: "INTEGER", nullable: false),
                schema_version = table.Column<string>(type: "TEXT", nullable: false),
                db_file_ref = table.Column<string>(type: "TEXT", nullable: false),
                db_sha256 = table.Column<string>(type: "TEXT", nullable: false),
                db_size_bytes = table.Column<long>(type: "INTEGER", nullable: false),
                journals_manifest_digest = table.Column<string>(type: "TEXT", nullable: true),
                total_size_bytes = table.Column<long>(type: "INTEGER", nullable: false),
                encrypted = table.Column<bool>(type: "INTEGER", nullable: false),
                key_id = table.Column<string>(type: "TEXT", nullable: true),
                storage_location = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_backup_manifests", x => x.manifest_id);
            });

        migrationBuilder.CreateTable(
            name: "base_snapshots",
            columns: table => new
            {
                snapshot_id = table.Column<string>(type: "TEXT", nullable: false),
                stamp_digest = table.Column<string>(type: "TEXT", nullable: false),
                pool_name = table.Column<string>(type: "TEXT", nullable: false),
                mode = table.Column<string>(type: "TEXT", nullable: false),
                runtime_type = table.Column<string>(type: "TEXT", nullable: false),
                region = table.Column<string>(type: "TEXT", nullable: false),
                architecture = table.Column<string>(type: "TEXT", nullable: false),
                disk_gb = table.Column<int>(type: "INTEGER", nullable: false),
                stored_bytes = table.Column<long>(type: "INTEGER", nullable: false),
                template_digest = table.Column<string>(type: "TEXT", nullable: false),
                setup_script_digest = table.Column<string>(type: "TEXT", nullable: false),
                noe_version = table.Column<string>(type: "TEXT", nullable: false),
                cli_versions_json = table.Column<string>(type: "TEXT", nullable: false),
                template_settings_json = table.Column<string>(type: "TEXT", nullable: true),
                source_sandbox_external_id = table.Column<string>(type: "TEXT", nullable: true),
                external_snapshot_ref = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                credential_free_verified = table.Column<bool>(type: "INTEGER", nullable: false),
                hygiene_passed = table.Column<bool>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                retired_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_base_snapshots", x => x.snapshot_id);
            });

        migrationBuilder.CreateTable(
            name: "budget_reservations",
            columns: table => new
            {
                reservation_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: true),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: true),
                reserved_usd = table.Column<decimal>(type: "TEXT", nullable: false),
                actual_usd = table.Column<decimal>(type: "TEXT", nullable: true),
                purpose = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                settled_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_budget_reservations", x => x.reservation_id);
            });

        migrationBuilder.CreateTable(
            name: "calls",
            columns: table => new
            {
                call_identity = table.Column<string>(type: "TEXT", nullable: false),
                handler_run_id = table.Column<string>(type: "TEXT", nullable: false),
                step_key = table.Column<string>(type: "TEXT", nullable: false),
                item_key = table.Column<string>(type: "TEXT", nullable: true),
                operation = table.Column<string>(type: "TEXT", nullable: false),
                input_digest = table.Column<string>(type: "TEXT", nullable: false),
                script_digest = table.Column<string>(type: "TEXT", nullable: false),
                manifest_digest = table.Column<string>(type: "TEXT", nullable: false),
                policy_digest = table.Column<string>(type: "TEXT", nullable: false),
                resumable = table.Column<bool>(type: "INTEGER", nullable: false),
                completed = table.Column<bool>(type: "INTEGER", nullable: false),
                result_json = table.Column<string>(type: "TEXT", nullable: true),
                effect_id = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                completed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_calls", x => x.call_identity);
            });

        migrationBuilder.CreateTable(
            name: "capability_manifests",
            columns: table => new
            {
                manifest_digest = table.Column<string>(type: "TEXT", nullable: false),
                subject_kind = table.Column<string>(type: "TEXT", nullable: false),
                subject_id = table.Column<string>(type: "TEXT", nullable: false),
                capabilities_json = table.Column<string>(type: "TEXT", nullable: false),
                outbound_allowlist_json = table.Column<string>(type: "TEXT", nullable: true),
                requires_owner_approval = table.Column<bool>(type: "INTEGER", nullable: false),
                approved_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                approved_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_capability_manifests", x => x.manifest_digest);
            });

        migrationBuilder.CreateTable(
            name: "check_attempts",
            columns: table => new
            {
                check_attempt_id = table.Column<string>(type: "TEXT", nullable: false),
                round_key = table.Column<string>(type: "TEXT", nullable: false),
                check_name = table.Column<string>(type: "TEXT", nullable: false),
                app_slug = table.Column<string>(type: "TEXT", nullable: true),
                is_external = table.Column<bool>(type: "INTEGER", nullable: false),
                attempt = table.Column<int>(type: "INTEGER", nullable: false),
                head_sha = table.Column<string>(type: "TEXT", nullable: false),
                verdict = table.Column<string>(type: "TEXT", nullable: false),
                exit_code = table.Column<int>(type: "INTEGER", nullable: true),
                duration_ms = table.Column<long>(type: "INTEGER", nullable: true),
                tree_sha_before = table.Column<string>(type: "TEXT", nullable: true),
                tree_sha_after = table.Column<string>(type: "TEXT", nullable: true),
                env_digest = table.Column<string>(type: "TEXT", nullable: true),
                check_definition_digest = table.Column<string>(type: "TEXT", nullable: true),
                dependency_inputs_digest = table.Column<string>(type: "TEXT", nullable: true),
                fault_kind = table.Column<string>(type: "TEXT", nullable: true),
                details_url = table.Column<string>(type: "TEXT", nullable: true),
                evidence_id = table.Column<string>(type: "TEXT", nullable: true),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                completed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_check_attempts", x => x.check_attempt_id);
            });

        migrationBuilder.CreateTable(
            name: "checkpoint_gaps",
            columns: table => new
            {
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                ordinal = table.Column<int>(type: "INTEGER", nullable: false),
                path = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                size_bytes = table.Column<long>(type: "INTEGER", nullable: true),
                reason = table.Column<string>(type: "TEXT", nullable: false),
                excluded_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                excluded_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_checkpoint_gaps", x => new { x.thread_id, x.ordinal, x.path });
            });

        migrationBuilder.CreateTable(
            name: "checkpoints",
            columns: table => new
            {
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                ordinal = table.Column<int>(type: "INTEGER", nullable: false),
                ref_name = table.Column<string>(type: "TEXT", nullable: false),
                revision = table.Column<string>(type: "TEXT", nullable: false),
                tree_digest = table.Column<string>(type: "TEXT", nullable: true),
                worktree_id = table.Column<string>(type: "TEXT", nullable: true),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                is_pre_rollback = table.Column<bool>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_checkpoints", x => new { x.thread_id, x.ordinal });
            });

        migrationBuilder.CreateTable(
            name: "coalescing_buckets",
            columns: table => new
            {
                bucket_key = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                pr_number = table.Column<int>(type: "INTEGER", nullable: true),
                head_sha = table.Column<string>(type: "TEXT", nullable: true),
                event_family = table.Column<string>(type: "TEXT", nullable: false),
                event_count = table.Column<int>(type: "INTEGER", nullable: false),
                event_ids_json = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                first_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                last_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                max_flush_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                flushed_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                flush_reason = table.Column<string>(type: "TEXT", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_coalescing_buckets", x => x.bucket_key);
            });

        migrationBuilder.CreateTable(
            name: "command_receipts",
            columns: table => new
            {
                command_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                owner_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                payload_digest = table.Column<string>(type: "TEXT", nullable: false),
                admission = table.Column<string>(type: "TEXT", nullable: false),
                result_json = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                recorded_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_command_receipts", x => x.command_id);
                table.CheckConstraint("ck_command_receipts_admission", "admission IN ('admitted', 'replayed', 'rejected_stale_epoch', 'rejected_digest_mismatch', 'rejected_no_permit', 'rejected_not_owner', 'rejected_policy')");
            });

        migrationBuilder.CreateTable(
            name: "compaction_adoptions",
            columns: table => new
            {
                provider_thread_id = table.Column<string>(type: "TEXT", nullable: false),
                copy_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                source_digest = table.Column<string>(type: "TEXT", nullable: false),
                copy_digest = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                completion_receipt = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                completed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_compaction_adoptions", x => new { x.provider_thread_id, x.copy_id });
                table.CheckConstraint("ck_compaction_adoptions_state", "state IN ('adopting', 'adopted', 'rolled_back')");
            });

        migrationBuilder.CreateTable(
            name: "context_handoffs",
            columns: table => new
            {
                handoff_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                target_instance_id = table.Column<string>(type: "TEXT", nullable: true),
                target_profile = table.Column<string>(type: "TEXT", nullable: true),
                payload = table.Column<string>(type: "TEXT", nullable: false),
                payload_digest = table.Column<string>(type: "TEXT", nullable: false),
                payload_utf8_bytes = table.Column<int>(type: "INTEGER", nullable: false),
                budget_bytes = table.Column<int>(type: "INTEGER", nullable: false),
                omitted_item_ids_json = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_context_handoffs", x => x.handoff_id);
                table.CheckConstraint("ck_context_handoffs_payload_size", "payload_utf8_bytes >= 0 AND payload_utf8_bytes <= budget_bytes AND budget_bytes <= 65536");
                table.CheckConstraint("ck_context_handoffs_state", "state IN ('pending', 'inline', 'injected', 'confirmed_unsent', 'adopted', 'discarded')");
            });

        migrationBuilder.CreateTable(
            name: "deletion_receipts",
            columns: table => new
            {
                receipt_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                external_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_generation = table.Column<long>(type: "INTEGER", nullable: false),
                evacuation_manifest_id = table.Column<string>(type: "TEXT", nullable: false),
                evacuation_manifest_digest = table.Column<string>(type: "TEXT", nullable: false),
                verification_ack_id = table.Column<string>(type: "TEXT", nullable: false),
                netbird_peer_cleanup_scheduled = table.Column<bool>(type: "INTEGER", nullable: false),
                issued_by = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                issued_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                confirmed_deleted_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_deletion_receipts", x => x.receipt_id);
            });

        migrationBuilder.CreateTable(
            name: "devices",
            columns: table => new
            {
                device_id = table.Column<string>(type: "TEXT", nullable: false),
                user_id = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                name = table.Column<string>(type: "TEXT", nullable: false),
                push_subscription_id = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_devices", x => x.device_id);
                table.CheckConstraint("ck_devices_kind", "kind IN ('desktop', 'browser', 'pwa')");
            });

        migrationBuilder.CreateTable(
            name: "drive_conflicts",
            columns: table => new
            {
                conflict_id = table.Column<string>(type: "TEXT", nullable: false),
                file_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                path = table.Column<string>(type: "TEXT", nullable: false),
                conflict_path = table.Column<string>(type: "TEXT", nullable: false),
                base_version = table.Column<long>(type: "INTEGER", nullable: false),
                winning_version = table.Column<long>(type: "INTEGER", nullable: false),
                winning_digest = table.Column<string>(type: "TEXT", nullable: false),
                losing_digest = table.Column<string>(type: "TEXT", nullable: false),
                created_by_user_id = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                resolved_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                resolved_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_drive_conflicts", x => x.conflict_id);
            });

        migrationBuilder.CreateTable(
            name: "drive_files",
            columns: table => new
            {
                file_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                path = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                content = table.Column<string>(type: "TEXT", nullable: false),
                content_digest = table.Column<string>(type: "TEXT", nullable: false),
                is_private = table.Column<bool>(type: "INTEGER", nullable: false),
                owner_user_id = table.Column<string>(type: "TEXT", nullable: true),
                conflict_of_path = table.Column<string>(type: "TEXT", nullable: true),
                base_version = table.Column<long>(type: "INTEGER", nullable: true),
                updated_by_user_id = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                deleted_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_drive_files", x => x.file_id);
                table.CheckConstraint("ck_drive_files_kind", "kind IN ('bot_md', 'team_md', 'notes_md', 'digest_md', 'agents_md', 'page')");
                table.CheckConstraint("ck_drive_files_private_owner", "is_private = 0 OR owner_user_id IS NOT NULL");
            });

        migrationBuilder.CreateTable(
            name: "drive_learning_proposals",
            columns: table => new
            {
                proposal_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                path = table.Column<string>(type: "TEXT", nullable: false),
                base_version = table.Column<long>(type: "INTEGER", nullable: false),
                patch = table.Column<string>(type: "TEXT", nullable: false),
                proposed_by_user_id = table.Column<string>(type: "TEXT", nullable: false),
                source_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                decided_by = table.Column<string>(type: "TEXT", nullable: true),
                decided_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_drive_learning_proposals", x => x.proposal_id);
                table.CheckConstraint("ck_drive_learning_proposals_state", "state IN ('open', 'approved', 'rejected', 'superseded')");
            });

        migrationBuilder.CreateTable(
            name: "drive_revisions",
            columns: table => new
            {
                file_id = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                path = table.Column<string>(type: "TEXT", nullable: false),
                content = table.Column<string>(type: "TEXT", nullable: false),
                content_digest = table.Column<string>(type: "TEXT", nullable: false),
                base_version = table.Column<long>(type: "INTEGER", nullable: true),
                updated_by_user_id = table.Column<string>(type: "TEXT", nullable: false),
                origin_peer_id = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_drive_revisions", x => new { x.file_id, x.version });
            });

        migrationBuilder.CreateTable(
            name: "effect_attempts",
            columns: table => new
            {
                attempt_id = table.Column<string>(type: "TEXT", nullable: false),
                effect_id = table.Column<string>(type: "TEXT", nullable: false),
                attempt_number = table.Column<int>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                request_digest = table.Column<string>(type: "TEXT", nullable: false),
                response_code = table.Column<int>(type: "INTEGER", nullable: true),
                response_digest = table.Column<string>(type: "TEXT", nullable: true),
                outcome = table.Column<string>(type: "TEXT", nullable: false),
                error_message = table.Column<string>(type: "TEXT", nullable: true),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                completed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_effect_attempts", x => x.attempt_id);
            });

        migrationBuilder.CreateTable(
            name: "effects",
            columns: table => new
            {
                effect_id = table.Column<string>(type: "TEXT", nullable: false),
                intent_key = table.Column<string>(type: "TEXT", nullable: false),
                effect_kind = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                effect_state = table.Column<string>(type: "TEXT", nullable: false),
                planned_term = table.Column<long>(type: "INTEGER", nullable: false),
                dispatched_term = table.Column<long>(type: "INTEGER", nullable: true),
                attempts = table.Column<int>(type: "INTEGER", nullable: false),
                payload_json = table.Column<string>(type: "TEXT", nullable: false),
                correlation_id = table.Column<string>(type: "TEXT", nullable: false),
                receipt_json = table.Column<string>(type: "TEXT", nullable: true),
                failure_reason = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                confirmed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_effects", x => x.effect_id);
            });

        migrationBuilder.CreateTable(
            name: "evacuation_acks",
            columns: table => new
            {
                ack_id = table.Column<string>(type: "TEXT", nullable: false),
                manifest_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_generation = table.Column<long>(type: "INTEGER", nullable: false),
                manifest_digest = table.Column<string>(type: "TEXT", nullable: false),
                replicated_to_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                anchor_reachable = table.Column<bool>(type: "INTEGER", nullable: false),
                all_transfers_certain = table.Column<bool>(type: "INTEGER", nullable: false),
                acknowledged_threads_json = table.Column<string>(type: "TEXT", nullable: false),
                journal_byte_length = table.Column<long>(type: "INTEGER", nullable: true),
                journal_sha256 = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                acknowledged_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_evacuation_acks", x => x.ack_id);
            });

        migrationBuilder.CreateTable(
            name: "evacuation_manifests",
            columns: table => new
            {
                manifest_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                external_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_generation = table.Column<long>(type: "INTEGER", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                manifest_digest = table.Column<string>(type: "TEXT", nullable: false),
                threads_json = table.Column<string>(type: "TEXT", nullable: false),
                scratch_directories_json = table.Column<string>(type: "TEXT", nullable: false),
                retained_artifact_digests_json = table.Column<string>(type: "TEXT", nullable: false),
                user_approved_exclusions_json = table.Column<string>(type: "TEXT", nullable: false),
                has_unresolved_gaps = table.Column<bool>(type: "INTEGER", nullable: false),
                all_mandatory_accounted_for = table.Column<bool>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_evacuation_manifests", x => x.manifest_id);
            });

        migrationBuilder.CreateTable(
            name: "evidence_records",
            columns: table => new
            {
                evidence_id = table.Column<string>(type: "TEXT", nullable: false),
                round_key = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                subject = table.Column<string>(type: "TEXT", nullable: false),
                attempt = table.Column<int>(type: "INTEGER", nullable: false),
                head_sha = table.Column<string>(type: "TEXT", nullable: false),
                tree_digest = table.Column<string>(type: "TEXT", nullable: false),
                policy_digest = table.Column<string>(type: "TEXT", nullable: false),
                env_digest = table.Column<string>(type: "TEXT", nullable: false),
                artifact_digests_json = table.Column<string>(type: "TEXT", nullable: false),
                verdict = table.Column<string>(type: "TEXT", nullable: false),
                fault_kind = table.Column<string>(type: "TEXT", nullable: true),
                source_name = table.Column<string>(type: "TEXT", nullable: true),
                source_app_slug = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_evidence_records", x => x.evidence_id);
            });

        migrationBuilder.CreateTable(
            name: "grant_generations",
            columns: table => new
            {
                scope_key = table.Column<string>(type: "TEXT", nullable: false),
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                reason = table.Column<string>(type: "TEXT", nullable: true),
                updated_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_grant_generations", x => x.scope_key);
            });

        migrationBuilder.CreateTable(
            name: "handler_runs",
            columns: table => new
            {
                handler_run_id = table.Column<string>(type: "TEXT", nullable: false),
                handler_id = table.Column<string>(type: "TEXT", nullable: false),
                handler_version_id = table.Column<string>(type: "TEXT", nullable: false),
                event_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                status = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                deterministic_seed = table.Column<long>(type: "INTEGER", nullable: false),
                deterministic_clock_ms = table.Column<long>(type: "INTEGER", nullable: false),
                host_calls_used = table.Column<int>(type: "INTEGER", nullable: false),
                cpu_ms = table.Column<long>(type: "INTEGER", nullable: false),
                wall_ms = table.Column<long>(type: "INTEGER", nullable: false),
                response_bytes = table.Column<long>(type: "INTEGER", nullable: false),
                replayed = table.Column<bool>(type: "INTEGER", nullable: false),
                error_code = table.Column<string>(type: "TEXT", nullable: true),
                error_message = table.Column<string>(type: "TEXT", nullable: true),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                completed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_handler_runs", x => x.handler_run_id);
            });

        migrationBuilder.CreateTable(
            name: "handler_versions",
            columns: table => new
            {
                handler_version_id = table.Column<string>(type: "TEXT", nullable: false),
                handler_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<int>(type: "INTEGER", nullable: false),
                source = table.Column<string>(type: "TEXT", nullable: false),
                status = table.Column<string>(type: "TEXT", nullable: false),
                script_digest = table.Column<string>(type: "TEXT", nullable: false),
                script_cas_ref = table.Column<string>(type: "TEXT", nullable: false),
                transpiled_cas_ref = table.Column<string>(type: "TEXT", nullable: true),
                manifest_digest = table.Column<string>(type: "TEXT", nullable: false),
                subscribed_event_types_json = table.Column<string>(type: "TEXT", nullable: false),
                capabilities_json = table.Column<string>(type: "TEXT", nullable: false),
                filters_json = table.Column<string>(type: "TEXT", nullable: false),
                type_checked = table.Column<bool>(type: "INTEGER", nullable: false),
                approved_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                activated_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_handler_versions", x => x.handler_version_id);
            });

        migrationBuilder.CreateTable(
            name: "handlers",
            columns: table => new
            {
                handler_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                name = table.Column<string>(type: "TEXT", nullable: false),
                source = table.Column<string>(type: "TEXT", nullable: false),
                status = table.Column<string>(type: "TEXT", nullable: false),
                active_version_id = table.Column<string>(type: "TEXT", nullable: true),
                default_routing = table.Column<string>(type: "TEXT", nullable: false),
                consecutive_failures = table.Column<int>(type: "INTEGER", nullable: false),
                granted_capabilities_json = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                disabled_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_handlers", x => x.handler_id);
            });

        migrationBuilder.CreateTable(
            name: "handoff_deliveries",
            columns: table => new
            {
                delivery_id = table.Column<string>(type: "TEXT", nullable: false),
                handoff_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                provider_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                run_id = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                attempt = table.Column<int>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_handoff_deliveries", x => x.delivery_id);
                table.CheckConstraint("ck_handoff_deliveries_state", "state IN ('pending', 'inline', 'injected', 'confirmed_unsent')");
            });

        migrationBuilder.CreateTable(
            name: "hlc_state",
            columns: table => new
            {
                peer_id = table.Column<string>(type: "TEXT", nullable: false),
                incarnation = table.Column<string>(type: "TEXT", nullable: false),
                physical_ms = table.Column<long>(type: "INTEGER", nullable: false),
                logical = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_hlc_state", x => x.peer_id);
            });

        migrationBuilder.CreateTable(
            name: "import_receipts",
            columns: table => new
            {
                import_id = table.Column<string>(type: "TEXT", nullable: false),
                source_kind = table.Column<string>(type: "TEXT", nullable: false),
                source_ref = table.Column<string>(type: "TEXT", nullable: false),
                source_digest = table.Column<string>(type: "TEXT", nullable: false),
                target_kind = table.Column<string>(type: "TEXT", nullable: false),
                target_id = table.Column<string>(type: "TEXT", nullable: false),
                transfer_id = table.Column<string>(type: "TEXT", nullable: true),
                package_digest = table.Column<string>(type: "TEXT", nullable: true),
                imported_by_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                imported_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_import_receipts", x => x.import_id);
                table.CheckConstraint("ck_import_receipts_source_kind", "source_kind IN ('codealta_session', 'bookmark', 'pending_resume', 'transfer_package')");
                table.CheckConstraint("ck_import_receipts_transfer_digest", "transfer_id IS NULL OR package_digest IS NOT NULL");
            });

        migrationBuilder.CreateTable(
            name: "inbox_receipts",
            columns: table => new
            {
                source = table.Column<string>(type: "TEXT", nullable: false),
                delivery_id = table.Column<string>(type: "TEXT", nullable: false),
                webhook_id = table.Column<string>(type: "TEXT", nullable: false),
                event_name = table.Column<string>(type: "TEXT", nullable: false),
                payload_digest = table.Column<string>(type: "TEXT", nullable: false),
                payload_ref = table.Column<string>(type: "TEXT", nullable: true),
                content_length = table.Column<long>(type: "INTEGER", nullable: false),
                signature_verified = table.Column<bool>(type: "INTEGER", nullable: false),
                event_id = table.Column<string>(type: "TEXT", nullable: true),
                origin_effect_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                received_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_inbox_receipts", x => new { x.source, x.delivery_id });
            });

        migrationBuilder.CreateTable(
            name: "invites",
            columns: table => new
            {
                invite_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                role = table.Column<string>(type: "TEXT", nullable: false),
                token_hash = table.Column<byte[]>(type: "BLOB", nullable: false),
                created_by = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                used_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                used_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_invites", x => x.invite_id);
                table.CheckConstraint("ck_invites_role", "role IN ('owner', 'collaborator', 'viewer')");
                table.CheckConstraint("ck_invites_token_hash", "length(token_hash) = 32");
            });

        migrationBuilder.CreateTable(
            name: "journal_generations",
            columns: table => new
            {
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                owner_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                relative_path = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                last_seq = table.Column<long>(type: "INTEGER", nullable: false),
                byte_end = table.Column<long>(type: "INTEGER", nullable: false),
                last_sha256 = table.Column<string>(type: "TEXT", nullable: true),
                opened_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                sealed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_journal_generations", x => new { x.thread_id, x.generation });
                table.CheckConstraint("ck_journal_generations_state", "state IN ('open', 'sealed', 'quarantined')");
            });

        migrationBuilder.CreateTable(
            name: "journal_refs",
            columns: table => new
            {
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                seq = table.Column<long>(type: "INTEGER", nullable: false),
                frame_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                byte_end = table.Column<long>(type: "INTEGER", nullable: false),
                frame_sha256 = table.Column<string>(type: "TEXT", nullable: false),
                prev_sha256 = table.Column<string>(type: "TEXT", nullable: true),
                recovered_orphan = table.Column<bool>(type: "INTEGER", nullable: false),
                committed_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_journal_refs", x => new { x.thread_id, x.generation, x.seq });
            });

        migrationBuilder.CreateTable(
            name: "lifecycle_holds",
            columns: table => new
            {
                hold_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                owner_ref = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: true),
                reason = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                acquired_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                released_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_lifecycle_holds", x => x.hold_id);
            });

        migrationBuilder.CreateTable(
            name: "mcp_oauth_grants",
            columns: table => new
            {
                grant_id = table.Column<string>(type: "TEXT", nullable: false),
                server_id = table.Column<string>(type: "TEXT", nullable: false),
                refresh_authority_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                secret_ref = table.Column<string>(type: "TEXT", nullable: false),
                scopes_json = table.Column<string>(type: "TEXT", nullable: true),
                grant_generation = table.Column<long>(type: "INTEGER", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_mcp_oauth_grants", x => x.grant_id);
            });

        migrationBuilder.CreateTable(
            name: "mcp_servers",
            columns: table => new
            {
                server_id = table.Column<string>(type: "TEXT", nullable: false),
                scope = table.Column<string>(type: "TEXT", nullable: false),
                scope_id = table.Column<string>(type: "TEXT", nullable: true),
                name = table.Column<string>(type: "TEXT", nullable: false),
                transport = table.Column<string>(type: "TEXT", nullable: false),
                endpoint = table.Column<string>(type: "TEXT", nullable: false),
                args_json = table.Column<string>(type: "TEXT", nullable: true),
                secret_ref = table.Column<string>(type: "TEXT", nullable: true),
                compatibility_json = table.Column<string>(type: "TEXT", nullable: true),
                enabled = table.Column<bool>(type: "INTEGER", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                hlc_physical_ms = table.Column<long>(type: "INTEGER", nullable: false),
                hlc_logical = table.Column<int>(type: "INTEGER", nullable: false),
                origin_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                deleted_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_mcp_servers", x => x.server_id);
            });

        migrationBuilder.CreateTable(
            name: "merge_intents",
            columns: table => new
            {
                merge_intent_id = table.Column<string>(type: "TEXT", nullable: false),
                request_id = table.Column<string>(type: "TEXT", nullable: false),
                round_key = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                repository_id = table.Column<string>(type: "TEXT", nullable: false),
                pr_number = table.Column<int>(type: "INTEGER", nullable: false),
                base_branch = table.Column<string>(type: "TEXT", nullable: false),
                expected_head_sha = table.Column<string>(type: "TEXT", nullable: false),
                expected_base_sha = table.Column<string>(type: "TEXT", nullable: false),
                policy_digest = table.Column<string>(type: "TEXT", nullable: false),
                method = table.Column<string>(type: "TEXT", nullable: false),
                is_merge_group = table.Column<bool>(type: "INTEGER", nullable: false),
                status = table.Column<string>(type: "TEXT", nullable: false),
                merge_commit_sha = table.Column<string>(type: "TEXT", nullable: true),
                update_attempts = table.Column<int>(type: "INTEGER", nullable: false),
                effect_id = table.Column<string>(type: "TEXT", nullable: true),
                requested_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                reason = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                completed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_merge_intents", x => x.merge_intent_id);
            });

        migrationBuilder.CreateTable(
            name: "model_profiles",
            columns: table => new
            {
                profile_id = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<int>(type: "INTEGER", nullable: false),
                provider = table.Column<string>(type: "TEXT", nullable: false),
                model_id = table.Column<string>(type: "TEXT", nullable: false),
                tier = table.Column<string>(type: "TEXT", nullable: false),
                context_window_tokens = table.Column<long>(type: "INTEGER", nullable: true),
                max_output_tokens = table.Column<long>(type: "INTEGER", nullable: true),
                reasoning_effort = table.Column<string>(type: "TEXT", nullable: true),
                capabilities_json = table.Column<string>(type: "TEXT", nullable: false),
                active = table.Column<bool>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_model_profiles", x => new { x.profile_id, x.version });
            });

        migrationBuilder.CreateTable(
            name: "native_heads",
            columns: table => new
            {
                provider_thread_id = table.Column<string>(type: "TEXT", nullable: false),
                instance_id = table.Column<string>(type: "TEXT", nullable: false),
                native_session_id = table.Column<string>(type: "TEXT", nullable: false),
                head_digest = table.Column<string>(type: "TEXT", nullable: false),
                cursor = table.Column<long>(type: "INTEGER", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_native_heads", x => x.provider_thread_id);
            });

        migrationBuilder.CreateTable(
            name: "needs_you",
            columns: table => new
            {
                request_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: true),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                title = table.Column<string>(type: "TEXT", nullable: false),
                summary = table.Column<string>(type: "TEXT", nullable: true),
                options_json = table.Column<string>(type: "TEXT", nullable: true),
                urgent = table.Column<bool>(type: "INTEGER", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                claimed_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                claimed_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                answered_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                answer_ref = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                resolved_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_needs_you", x => x.request_id);
            });

        migrationBuilder.CreateTable(
            name: "needs_you_claims",
            columns: table => new
            {
                claim_id = table.Column<string>(type: "TEXT", nullable: false),
                request_id = table.Column<string>(type: "TEXT", nullable: false),
                claimed_by_user_id = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                claimed_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                released_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_needs_you_claims", x => x.claim_id);
            });

        migrationBuilder.CreateTable(
            name: "noe_schema_meta",
            columns: table => new
            {
                key = table.Column<string>(type: "TEXT", nullable: false),
                value = table.Column<string>(type: "TEXT", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_noe_schema_meta", x => x.key);
            });

        migrationBuilder.CreateTable(
            name: "oplog",
            columns: table => new
            {
                origin_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                incarnation = table.Column<string>(type: "TEXT", nullable: false),
                seq = table.Column<long>(type: "INTEGER", nullable: false),
                hlc = table.Column<string>(type: "TEXT", nullable: false),
                hlc_physical_ms = table.Column<long>(type: "INTEGER", nullable: false),
                entity_type = table.Column<string>(type: "TEXT", nullable: false),
                entity_id = table.Column<string>(type: "TEXT", nullable: false),
                op_kind = table.Column<string>(type: "TEXT", nullable: false),
                consistency_class = table.Column<string>(type: "TEXT", nullable: false),
                mutation_json = table.Column<string>(type: "TEXT", nullable: false),
                mutation_digest = table.Column<string>(type: "TEXT", nullable: false),
                owner_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                owner_peer_id = table.Column<string>(type: "TEXT", nullable: true),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: true),
                quarantined = table.Column<bool>(type: "INTEGER", nullable: false),
                received_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_oplog", x => new { x.origin_peer_id, x.incarnation, x.seq });
            });

        migrationBuilder.CreateTable(
            name: "peer_cursors",
            columns: table => new
            {
                peer_id = table.Column<string>(type: "TEXT", nullable: false),
                origin_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                origin_incarnation = table.Column<string>(type: "TEXT", nullable: false),
                contiguous_seq = table.Column<long>(type: "INTEGER", nullable: false),
                max_seen_seq = table.Column<long>(type: "INTEGER", nullable: false),
                snapshot_generation = table.Column<long>(type: "INTEGER", nullable: true),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_peer_cursors", x => new { x.peer_id, x.origin_peer_id, x.origin_incarnation });
            });

        migrationBuilder.CreateTable(
            name: "peers",
            columns: table => new
            {
                peer_id = table.Column<string>(type: "TEXT", nullable: false),
                incarnation = table.Column<string>(type: "TEXT", nullable: false),
                role = table.Column<string>(type: "TEXT", nullable: false),
                trust_level = table.Column<string>(type: "TEXT", nullable: false),
                display_name = table.Column<string>(type: "TEXT", nullable: false),
                is_voter = table.Column<bool>(type: "INTEGER", nullable: false),
                netbird_peer_ref = table.Column<string>(type: "TEXT", nullable: true),
                lww_hlc = table.Column<string>(type: "TEXT", nullable: false),
                first_seen_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                last_seen_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                retired_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_peers", x => new { x.peer_id, x.incarnation });
                table.CheckConstraint("ck_peers_role", "role IN ('anchor', 'desktop', 'worker', 'sandbox')");
                table.CheckConstraint("ck_peers_trust_level", "trust_level IN ('trusted_admin', 'worker', 'sandbox')");
            });

        migrationBuilder.CreateTable(
            name: "placement_reservations",
            columns: table => new
            {
                reservation_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: true),
                host_peer_id = table.Column<string>(type: "TEXT", nullable: true),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                trust_group = table.Column<string>(type: "TEXT", nullable: false),
                turn_slots = table.Column<int>(type: "INTEGER", nullable: false),
                estimated_ram_mb = table.Column<long>(type: "INTEGER", nullable: false),
                estimated_disk_growth_gib = table.Column<double>(type: "REAL", nullable: false),
                reserved_budget_usd = table.Column<decimal>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                released_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_placement_reservations", x => x.reservation_id);
            });

        migrationBuilder.CreateTable(
            name: "policy_versions",
            columns: table => new
            {
                policy_version_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                trusted_base_sha = table.Column<string>(type: "TEXT", nullable: false),
                policy_digest = table.Column<string>(type: "TEXT", nullable: false),
                policy_json = table.Column<string>(type: "TEXT", nullable: false),
                trust_group = table.Column<string>(type: "TEXT", nullable: false),
                auto_merge_frozen = table.Column<bool>(type: "INTEGER", nullable: false),
                allow_empty_protected_paths = table.Column<bool>(type: "INTEGER", nullable: false),
                author_user_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                superseded_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_policy_versions", x => x.policy_version_id);
            });

        migrationBuilder.CreateTable(
            name: "project_bots",
            columns: table => new
            {
                bot_thread_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                repository_id = table.Column<string>(type: "TEXT", nullable: false),
                accent_token = table.Column<string>(type: "TEXT", nullable: false),
                default_branch = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_project_bots", x => x.bot_thread_id);
            });

        migrationBuilder.CreateTable(
            name: "projects",
            columns: table => new
            {
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                name = table.Column<string>(type: "TEXT", nullable: false),
                description = table.Column<string>(type: "TEXT", nullable: true),
                accent_token = table.Column<string>(type: "TEXT", nullable: false),
                default_branch = table.Column<string>(type: "TEXT", nullable: false),
                lww_hlc = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                archived_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_projects", x => x.project_id);
            });

        migrationBuilder.CreateTable(
            name: "protected_path_sets",
            columns: table => new
            {
                path_set_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                paths_json = table.Column<string>(type: "TEXT", nullable: false),
                allow_empty = table.Column<bool>(type: "INTEGER", nullable: false),
                source = table.Column<string>(type: "TEXT", nullable: false),
                digest = table.Column<string>(type: "TEXT", nullable: false),
                updated_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_protected_path_sets", x => x.path_set_id);
            });

        migrationBuilder.CreateTable(
            name: "provider_accounts",
            columns: table => new
            {
                account_id = table.Column<string>(type: "TEXT", nullable: false),
                provider_kind = table.Column<string>(type: "TEXT", nullable: false),
                display_name = table.Column<string>(type: "TEXT", nullable: false),
                owner_user_id = table.Column<string>(type: "TEXT", nullable: true),
                workspace_id = table.Column<string>(type: "TEXT", nullable: true),
                external_account_ref = table.Column<string>(type: "TEXT", nullable: false),
                auth_kind = table.Column<string>(type: "TEXT", nullable: false),
                secret_id = table.Column<string>(type: "TEXT", nullable: true),
                rpm_limit = table.Column<int>(type: "INTEGER", nullable: true),
                tpm_limit = table.Column<long>(type: "INTEGER", nullable: true),
                concurrency_limit = table.Column<int>(type: "INTEGER", nullable: true),
                cost_window_json = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                disabled_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_provider_accounts", x => x.account_id);
                table.CheckConstraint("ck_provider_accounts_auth_kind", "auth_kind IN ('api_key', 'subscription', 'oauth')");
            });

        migrationBuilder.CreateTable(
            name: "provider_grants",
            columns: table => new
            {
                grant_id = table.Column<string>(type: "TEXT", nullable: false),
                provider_account_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_user_id = table.Column<string>(type: "TEXT", nullable: false),
                grantee = table.Column<string>(type: "TEXT", nullable: false),
                scope = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_provider_grants", x => x.grant_id);
            });

        migrationBuilder.CreateTable(
            name: "provider_instances",
            columns: table => new
            {
                instance_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: true),
                name = table.Column<string>(type: "TEXT", nullable: false),
                provider_kind = table.Column<string>(type: "TEXT", nullable: false),
                harness_parity = table.Column<string>(type: "TEXT", nullable: false),
                provider_account_id = table.Column<string>(type: "TEXT", nullable: true),
                peer_id = table.Column<string>(type: "TEXT", nullable: true),
                generation_version = table.Column<string>(type: "TEXT", nullable: true),
                config_json = table.Column<string>(type: "TEXT", nullable: false),
                enabled = table.Column<bool>(type: "INTEGER", nullable: false),
                lww_hlc = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_provider_instances", x => x.instance_id);
            });

        migrationBuilder.CreateTable(
            name: "provider_profiles",
            columns: table => new
            {
                provider_profile_id = table.Column<string>(type: "TEXT", nullable: false),
                provider = table.Column<string>(type: "TEXT", nullable: false),
                endpoint = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<int>(type: "INTEGER", nullable: false),
                model_id_format = table.Column<string>(type: "TEXT", nullable: false),
                wire_api = table.Column<string>(type: "TEXT", nullable: false),
                reasoning_param_path = table.Column<string>(type: "TEXT", nullable: true),
                pricing_json = table.Column<string>(type: "TEXT", nullable: false),
                capabilities_json = table.Column<string>(type: "TEXT", nullable: false),
                effective_from_ms = table.Column<long>(type: "INTEGER", nullable: false),
                effective_until_ms = table.Column<long>(type: "INTEGER", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_provider_profiles", x => x.provider_profile_id);
            });

        migrationBuilder.CreateTable(
            name: "provider_sessions",
            columns: table => new
            {
                instance_id = table.Column<string>(type: "TEXT", nullable: false),
                native_session_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                generation_version = table.Column<string>(type: "TEXT", nullable: false),
                resume_token = table.Column<string>(type: "TEXT", nullable: true),
                opened_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                closed_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                close_reason = table.Column<string>(type: "TEXT", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_provider_sessions", x => new { x.instance_id, x.native_session_id });
            });

        migrationBuilder.CreateTable(
            name: "provider_threads",
            columns: table => new
            {
                provider_thread_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                instance_id = table.Column<string>(type: "TEXT", nullable: false),
                provider_kind = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                parent_provider_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                retired_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_provider_threads", x => x.provider_thread_id);
                table.CheckConstraint("ck_provider_threads_state", "state IN ('active', 'copy', 'retired')");
            });

        migrationBuilder.CreateTable(
            name: "provider_turns",
            columns: table => new
            {
                turn_id = table.Column<string>(type: "TEXT", nullable: false),
                run_id = table.Column<string>(type: "TEXT", nullable: false),
                attempt_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                provider_thread_id = table.Column<string>(type: "TEXT", nullable: false),
                ordinal = table.Column<int>(type: "INTEGER", nullable: false),
                native_turn_ref = table.Column<string>(type: "TEXT", nullable: true),
                status = table.Column<string>(type: "TEXT", nullable: false),
                journal_generation = table.Column<long>(type: "INTEGER", nullable: false),
                first_seq = table.Column<long>(type: "INTEGER", nullable: false),
                last_seq = table.Column<long>(type: "INTEGER", nullable: true),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                ended_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_provider_turns", x => x.turn_id);
            });

        migrationBuilder.CreateTable(
            name: "push_subscriptions",
            columns: table => new
            {
                subscription_id = table.Column<string>(type: "TEXT", nullable: false),
                user_id = table.Column<string>(type: "TEXT", nullable: false),
                device_id = table.Column<string>(type: "TEXT", nullable: false),
                endpoint = table.Column<string>(type: "TEXT", nullable: false),
                p256dh_key = table.Column<string>(type: "TEXT", nullable: false),
                auth_key = table.Column<string>(type: "TEXT", nullable: false),
                active = table.Column<bool>(type: "INTEGER", nullable: false),
                hlc_physical_ms = table.Column<long>(type: "INTEGER", nullable: false),
                hlc_logical = table.Column<int>(type: "INTEGER", nullable: false),
                origin_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_push_subscriptions", x => x.subscription_id);
            });

        migrationBuilder.CreateTable(
            name: "quota_leases",
            columns: table => new
            {
                lease_id = table.Column<string>(type: "TEXT", nullable: false),
                provider_account_id = table.Column<string>(type: "TEXT", nullable: false),
                peer_id = table.Column<string>(type: "TEXT", nullable: false),
                rpm_quota = table.Column<int>(type: "INTEGER", nullable: false),
                tpm_quota = table.Column<long>(type: "INTEGER", nullable: false),
                concurrency_quota = table.Column<int>(type: "INTEGER", nullable: false),
                cost_cap_usd = table.Column<decimal>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                issued_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                renewed_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                released_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_quota_leases", x => x.lease_id);
            });

        migrationBuilder.CreateTable(
            name: "repositories",
            columns: table => new
            {
                repository_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                host = table.Column<string>(type: "TEXT", nullable: false),
                owner = table.Column<string>(type: "TEXT", nullable: false),
                name = table.Column<string>(type: "TEXT", nullable: false),
                remote_url = table.Column<string>(type: "TEXT", nullable: false),
                default_branch = table.Column<string>(type: "TEXT", nullable: false),
                github_installation_id = table.Column<long>(type: "INTEGER", nullable: true),
                lww_hlc = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_repositories", x => x.repository_id);
            });

        migrationBuilder.CreateTable(
            name: "restore_drills",
            columns: table => new
            {
                drill_id = table.Column<string>(type: "TEXT", nullable: false),
                backup_manifest_id = table.Column<string>(type: "TEXT", nullable: false),
                target_kind = table.Column<string>(type: "TEXT", nullable: false),
                outcome = table.Column<string>(type: "TEXT", nullable: false),
                duration_ms = table.Column<long>(type: "INTEGER", nullable: false),
                verified_rows = table.Column<long>(type: "INTEGER", nullable: false),
                integrity_ok = table.Column<bool>(type: "INTEGER", nullable: false),
                new_incarnation_minted = table.Column<bool>(type: "INTEGER", nullable: false),
                diagnostics_json = table.Column<string>(type: "TEXT", nullable: true),
                run_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                executed_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_restore_drills", x => x.drill_id);
            });

        migrationBuilder.CreateTable(
            name: "review_findings",
            columns: table => new
            {
                finding_id = table.Column<string>(type: "TEXT", nullable: false),
                round_key = table.Column<string>(type: "TEXT", nullable: false),
                head_sha = table.Column<string>(type: "TEXT", nullable: false),
                severity = table.Column<string>(type: "TEXT", nullable: false),
                triage = table.Column<string>(type: "TEXT", nullable: false),
                angle = table.Column<string>(type: "TEXT", nullable: false),
                file_path = table.Column<string>(type: "TEXT", nullable: false),
                line = table.Column<int>(type: "INTEGER", nullable: false),
                summary = table.Column<string>(type: "TEXT", nullable: false),
                suggestion = table.Column<string>(type: "TEXT", nullable: true),
                resolved_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_review_findings", x => x.finding_id);
            });

        migrationBuilder.CreateTable(
            name: "routing_decisions",
            columns: table => new
            {
                decision_id = table.Column<string>(type: "TEXT", nullable: false),
                event_id = table.Column<string>(type: "TEXT", nullable: false),
                event_type = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                decision = table.Column<string>(type: "TEXT", nullable: false),
                matched_handlers_json = table.Column<string>(type: "TEXT", nullable: false),
                coalesce_bucket_key = table.Column<string>(type: "TEXT", nullable: true),
                coalesced = table.Column<bool>(type: "INTEGER", nullable: false),
                loop_suppressed = table.Column<bool>(type: "INTEGER", nullable: false),
                suppression_reason = table.Column<string>(type: "TEXT", nullable: true),
                causation_depth = table.Column<int>(type: "INTEGER", nullable: false),
                origin_effect_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                decided_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_routing_decisions", x => x.decision_id);
            });

        migrationBuilder.CreateTable(
            name: "run_attempts",
            columns: table => new
            {
                attempt_id = table.Column<string>(type: "TEXT", nullable: false),
                run_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                attempt_number = table.Column<int>(type: "INTEGER", nullable: false),
                instance_id = table.Column<string>(type: "TEXT", nullable: false),
                generation_version = table.Column<string>(type: "TEXT", nullable: false),
                status = table.Column<string>(type: "TEXT", nullable: false),
                is_gated_continuation = table.Column<bool>(type: "INTEGER", nullable: false),
                input_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                output_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                cache_read_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                cache_write_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                ended_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                end_reason = table.Column<string>(type: "TEXT", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_run_attempts", x => x.attempt_id);
                table.CheckConstraint("ck_run_attempts_status", "status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')");
            });

        migrationBuilder.CreateTable(
            name: "run_facts",
            columns: table => new
            {
                fact_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: true),
                run_id = table.Column<string>(type: "TEXT", nullable: true),
                specialist_role = table.Column<string>(type: "TEXT", nullable: true),
                provider = table.Column<string>(type: "TEXT", nullable: false),
                model_id = table.Column<string>(type: "TEXT", nullable: false),
                outcome = table.Column<string>(type: "TEXT", nullable: false),
                input_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                output_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                cache_hit_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                cache_miss_tokens = table.Column<long>(type: "INTEGER", nullable: false),
                cost_usd = table.Column<decimal>(type: "TEXT", nullable: false),
                duration_ms = table.Column<long>(type: "INTEGER", nullable: false),
                fault_kind = table.Column<string>(type: "TEXT", nullable: true),
                env_digest = table.Column<string>(type: "TEXT", nullable: true),
                recorded_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_run_facts", x => x.fact_id);
            });

        migrationBuilder.CreateTable(
            name: "runs",
            columns: table => new
            {
                run_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                command_id = table.Column<string>(type: "TEXT", nullable: true),
                status = table.Column<string>(type: "TEXT", nullable: false),
                actor_user_id = table.Column<string>(type: "TEXT", nullable: true),
                run_as_user_id = table.Column<string>(type: "TEXT", nullable: true),
                run_as_policy = table.Column<string>(type: "TEXT", nullable: false),
                grant_id = table.Column<string>(type: "TEXT", nullable: true),
                foreground = table.Column<bool>(type: "INTEGER", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                started_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                ended_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_runs", x => x.run_id);
                table.CheckConstraint("ck_runs_run_as_policy", "run_as_policy IN ('actor', 'bot_default', 'explicit_grant')");
                table.CheckConstraint("ck_runs_status", "status IN ('queued', 'running', 'completed', 'failed', 'interrupted', 'cancelled')");
            });

        migrationBuilder.CreateTable(
            name: "sandbox_intents",
            columns: table => new
            {
                intent_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                idempotency_key = table.Column<string>(type: "TEXT", nullable: false),
                pool = table.Column<string>(type: "TEXT", nullable: false),
                runtime_type = table.Column<string>(type: "TEXT", nullable: false),
                shape = table.Column<string>(type: "TEXT", nullable: false),
                region = table.Column<string>(type: "TEXT", nullable: false),
                disk_gb = table.Column<int>(type: "INTEGER", nullable: false),
                trust_group = table.Column<string>(type: "TEXT", nullable: false),
                request_digest = table.Column<string>(type: "TEXT", nullable: false),
                request_json = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                external_id = table.Column<string>(type: "TEXT", nullable: true),
                http_status_code = table.Column<int>(type: "INTEGER", nullable: true),
                replayed = table.Column<bool>(type: "INTEGER", nullable: false),
                last_error = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_sandbox_intents", x => x.intent_id);
            });

        migrationBuilder.CreateTable(
            name: "sandboxes",
            columns: table => new
            {
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                external_id = table.Column<string>(type: "TEXT", nullable: false),
                provider = table.Column<string>(type: "TEXT", nullable: false),
                pool = table.Column<string>(type: "TEXT", nullable: false),
                runtime_type = table.Column<string>(type: "TEXT", nullable: false),
                shape = table.Column<string>(type: "TEXT", nullable: false),
                region = table.Column<string>(type: "TEXT", nullable: false),
                disk_gb = table.Column<int>(type: "INTEGER", nullable: false),
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                state_version = table.Column<long>(type: "INTEGER", nullable: false),
                trust_group = table.Column<string>(type: "TEXT", nullable: false),
                auto_sleep = table.Column<bool>(type: "INTEGER", nullable: false),
                idle_timeout_seconds = table.Column<int>(type: "INTEGER", nullable: false),
                auto_wake = table.Column<bool>(type: "INTEGER", nullable: false),
                auto_delete_seconds = table.Column<int>(type: "INTEGER", nullable: true),
                guest_port = table.Column<int>(type: "INTEGER", nullable: false),
                source_snapshot_id = table.Column<string>(type: "TEXT", nullable: true),
                mesh_peer_id = table.Column<string>(type: "TEXT", nullable: true),
                readiness_stage = table.Column<string>(type: "TEXT", nullable: true),
                metadata_json = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                last_activity_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                deleted_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_sandboxes", x => x.sandbox_id);
            });

        migrationBuilder.CreateTable(
            name: "secret_grants",
            columns: table => new
            {
                grant_id = table.Column<string>(type: "TEXT", nullable: false),
                secret_id = table.Column<string>(type: "TEXT", nullable: false),
                peer_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                provider_instance_id = table.Column<string>(type: "TEXT", nullable: false),
                run_id = table.Column<string>(type: "TEXT", nullable: false),
                capability_name = table.Column<string>(type: "TEXT", nullable: false),
                capability_qualifier = table.Column<string>(type: "TEXT", nullable: true),
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                issued_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_secret_grants", x => x.grant_id);
            });

        migrationBuilder.CreateTable(
            name: "secret_request_bindings",
            columns: table => new
            {
                ref_id = table.Column<string>(type: "TEXT", nullable: false),
                ref_hash = table.Column<string>(type: "TEXT", nullable: false),
                request_id = table.Column<string>(type: "TEXT", nullable: false),
                session_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                operation = table.Column<string>(type: "TEXT", nullable: false),
                consumer = table.Column<string>(type: "TEXT", nullable: false),
                consumer_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                consumed = table.Column<bool>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                consumed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_secret_request_bindings", x => x.ref_id);
            });

        migrationBuilder.CreateTable(
            name: "secrets",
            columns: table => new
            {
                secret_id = table.Column<string>(type: "TEXT", nullable: false),
                key_id = table.Column<string>(type: "TEXT", nullable: false),
                format_version = table.Column<int>(type: "INTEGER", nullable: false),
                nonce = table.Column<byte[]>(type: "BLOB", nullable: false),
                ciphertext = table.Column<byte[]>(type: "BLOB", nullable: false),
                tag = table.Column<byte[]>(type: "BLOB", nullable: false),
                aad_identity = table.Column<string>(type: "TEXT", nullable: false),
                scope = table.Column<string>(type: "TEXT", nullable: false),
                scope_id = table.Column<string>(type: "TEXT", nullable: true),
                name = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                fingerprint_hmac = table.Column<byte[]>(type: "BLOB", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                updated_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                deleted_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_secrets", x => x.secret_id);
            });

        migrationBuilder.CreateTable(
            name: "shared_snapshots",
            columns: table => new
            {
                snapshot_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                source_ref = table.Column<string>(type: "TEXT", nullable: false),
                frozen_html_ref = table.Column<string>(type: "TEXT", nullable: false),
                frozen_json_ref = table.Column<string>(type: "TEXT", nullable: true),
                content_digest = table.Column<string>(type: "TEXT", nullable: false),
                hmac_digest = table.Column<byte[]>(type: "BLOB", nullable: false),
                key_generation = table.Column<long>(type: "INTEGER", nullable: false),
                public_route = table.Column<bool>(type: "INTEGER", nullable: false),
                view_count = table.Column<long>(type: "INTEGER", nullable: false),
                created_by = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                revoked_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_shared_snapshots", x => x.snapshot_id);
                table.CheckConstraint("ck_shared_snapshots_hmac_digest", "length(hmac_digest) = 32");
                table.CheckConstraint("ck_shared_snapshots_kind", "kind IN ('pow', 'page', 'report', 'thread_excerpt')");
            });

        migrationBuilder.CreateTable(
            name: "skill_pins",
            columns: table => new
            {
                run_id = table.Column<string>(type: "TEXT", nullable: false),
                skill_id = table.Column<string>(type: "TEXT", nullable: false),
                digest = table.Column<string>(type: "TEXT", nullable: false),
                pinned_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_skill_pins", x => new { x.run_id, x.skill_id });
            });

        migrationBuilder.CreateTable(
            name: "skills",
            columns: table => new
            {
                skill_id = table.Column<string>(type: "TEXT", nullable: false),
                origin = table.Column<string>(type: "TEXT", nullable: false),
                scope_id = table.Column<string>(type: "TEXT", nullable: true),
                name = table.Column<string>(type: "TEXT", nullable: false),
                digest = table.Column<string>(type: "TEXT", nullable: false),
                permissions = table.Column<string>(type: "TEXT", nullable: false),
                is_privileged = table.Column<bool>(type: "INTEGER", nullable: false),
                approval_state = table.Column<string>(type: "TEXT", nullable: false),
                repository_revision = table.Column<string>(type: "TEXT", nullable: true),
                shadows_skill_id = table.Column<string>(type: "TEXT", nullable: true),
                approved_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                hlc_physical_ms = table.Column<long>(type: "INTEGER", nullable: false),
                hlc_logical = table.Column<int>(type: "INTEGER", nullable: false),
                origin_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                approved_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                deleted_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_skills", x => x.skill_id);
            });

        migrationBuilder.CreateTable(
            name: "snapshot_dependencies",
            columns: table => new
            {
                snapshot_id = table.Column<string>(type: "TEXT", nullable: false),
                dependent_kind = table.Column<string>(type: "TEXT", nullable: false),
                dependent_id = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                released_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_snapshot_dependencies", x => new { x.snapshot_id, x.dependent_kind, x.dependent_id });
            });

        migrationBuilder.CreateTable(
            name: "snapshot_generations",
            columns: table => new
            {
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                snapshot_id = table.Column<string>(type: "TEXT", nullable: false),
                digest = table.Column<string>(type: "TEXT", nullable: false),
                watermarks_json = table.Column<string>(type: "TEXT", nullable: false),
                storage_ref = table.Column<string>(type: "TEXT", nullable: false),
                size_bytes = table.Column<long>(type: "INTEGER", nullable: false),
                created_by_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_snapshot_generations", x => x.generation);
            });

        migrationBuilder.CreateTable(
            name: "stacked_pr_chains",
            columns: table => new
            {
                chain_id = table.Column<string>(type: "TEXT", nullable: false),
                work_item_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                repository_id = table.Column<string>(type: "TEXT", nullable: false),
                root_base_branch = table.Column<string>(type: "TEXT", nullable: false),
                merge_policy = table.Column<string>(type: "TEXT", nullable: false),
                nodes_json = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_stacked_pr_chains", x => x.chain_id);
            });

        migrationBuilder.CreateTable(
            name: "task_folders",
            columns: table => new
            {
                work_item_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                sandbox_id = table.Column<string>(type: "TEXT", nullable: false),
                folder_path = table.Column<string>(type: "TEXT", nullable: false),
                merge_policy = table.Column<string>(type: "TEXT", nullable: false),
                combined_lease_id = table.Column<string>(type: "TEXT", nullable: false),
                repositories_json = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_task_folders", x => x.work_item_id);
            });

        migrationBuilder.CreateTable(
            name: "thread_owners",
            columns: table => new
            {
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                owner_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                authority_log_index = table.Column<long>(type: "INTEGER", nullable: false),
                transfer_id = table.Column<string>(type: "TEXT", nullable: true),
                committed_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                superseded_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_thread_owners", x => new { x.thread_id, x.owner_epoch });
                table.CheckConstraint("ck_thread_owners_owner_epoch", "owner_epoch > 0");
            });

        migrationBuilder.CreateTable(
            name: "thread_transfers",
            columns: table => new
            {
                transfer_id = table.Column<string>(type: "TEXT", nullable: false),
                command_id = table.Column<string>(type: "TEXT", nullable: false),
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                from_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                from_epoch = table.Column<long>(type: "INTEGER", nullable: false),
                to_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                transfer_trigger = table.Column<string>(type: "TEXT", nullable: false),
                carry_children_as_branches = table.Column<bool>(type: "INTEGER", nullable: false),
                package_digest = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                reason = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_thread_transfers", x => x.transfer_id);
                table.CheckConstraint("ck_thread_transfers_distinct_peers", "from_peer_id <> to_peer_id");
                table.CheckConstraint("ck_thread_transfers_state", "state IN ('requested', 'source_frozen', 'package_durable', 'destination_prepared', 'ownership_committed', 'destination_activated', 'source_retired', 'rolled_back', 'failed')");
                table.CheckConstraint("ck_thread_transfers_transfer_trigger", "transfer_trigger IN ('user_request', 'rebalance', 'pre_delete_evacuation')");
            });

        migrationBuilder.CreateTable(
            name: "threads",
            columns: table => new
            {
                thread_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: true),
                parent_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                root_thread_id = table.Column<string>(type: "TEXT", nullable: true),
                work_item_id = table.Column<string>(type: "TEXT", nullable: true),
                kind = table.Column<string>(type: "TEXT", nullable: false),
                specialist_role = table.Column<string>(type: "TEXT", nullable: true),
                title = table.Column<string>(type: "TEXT", nullable: false),
                status = table.Column<string>(type: "TEXT", nullable: false),
                visibility = table.Column<string>(type: "TEXT", nullable: false),
                created_by_user_id = table.Column<string>(type: "TEXT", nullable: true),
                lww_hlc = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_threads", x => x.thread_id);
                table.CheckConstraint("ck_threads_kind", "kind IN ('bot', 'specialist', 'subagent', 'side', 'fork')");
                table.CheckConstraint("ck_threads_status", "status IN ('working', 'waiting', 'failed', 'idle')");
                table.CheckConstraint("ck_threads_visibility", "visibility IN ('active', 'settled', 'archived')");
            });

        migrationBuilder.CreateTable(
            name: "user_notes",
            columns: table => new
            {
                user_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                content = table.Column<string>(type: "TEXT", nullable: false),
                content_digest = table.Column<string>(type: "TEXT", nullable: false),
                version = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_user_notes", x => new { x.user_id, x.project_id });
            });

        migrationBuilder.CreateTable(
            name: "users",
            columns: table => new
            {
                user_id = table.Column<string>(type: "TEXT", nullable: false),
                display_name = table.Column<string>(type: "TEXT", nullable: false),
                handle = table.Column<string>(type: "TEXT", nullable: false),
                avatar_accent = table.Column<string>(type: "TEXT", nullable: false),
                netbird_user_ref = table.Column<string>(type: "TEXT", nullable: true),
                password_verifier = table.Column<string>(type: "TEXT", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                disabled_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_users", x => x.user_id);
            });

        migrationBuilder.CreateTable(
            name: "vault_key_generations",
            columns: table => new
            {
                key_id = table.Column<string>(type: "TEXT", nullable: false),
                generation = table.Column<long>(type: "INTEGER", nullable: false),
                format_version = table.Column<int>(type: "INTEGER", nullable: false),
                algorithm = table.Column<string>(type: "TEXT", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                password_wrapped = table.Column<bool>(type: "INTEGER", nullable: false),
                wrapped_key_ciphertext = table.Column<byte[]>(type: "BLOB", nullable: true),
                wrap_salt = table.Column<byte[]>(type: "BLOB", nullable: true),
                wrap_nonce = table.Column<byte[]>(type: "BLOB", nullable: true),
                wrap_tag = table.Column<byte[]>(type: "BLOB", nullable: true),
                wrap_iterations = table.Column<int>(type: "INTEGER", nullable: true),
                sentinel_ciphertext = table.Column<byte[]>(type: "BLOB", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                overlap_until_ms = table.Column<long>(type: "INTEGER", nullable: true),
                retired_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_vault_key_generations", x => x.key_id);
            });

        migrationBuilder.CreateTable(
            name: "verification_rounds",
            columns: table => new
            {
                round_key = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                repository_id = table.Column<string>(type: "TEXT", nullable: false),
                pr_number = table.Column<int>(type: "INTEGER", nullable: false),
                round_number = table.Column<int>(type: "INTEGER", nullable: false),
                head_sha = table.Column<string>(type: "TEXT", nullable: false),
                base_sha = table.Column<string>(type: "TEXT", nullable: false),
                policy_digest = table.Column<string>(type: "TEXT", nullable: false),
                is_merge_group = table.Column<bool>(type: "INTEGER", nullable: false),
                state = table.Column<string>(type: "TEXT", nullable: false),
                update_attempts = table.Column<int>(type: "INTEGER", nullable: false),
                protected_path_triggered = table.Column<bool>(type: "INTEGER", nullable: false),
                protected_path_approved = table.Column<bool>(type: "INTEGER", nullable: false),
                expected_required_checks_json = table.Column<string>(type: "TEXT", nullable: false),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                verified_at_ms = table.Column<long>(type: "INTEGER", nullable: true),
                superseded_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_verification_rounds", x => x.round_key);
            });

        migrationBuilder.CreateTable(
            name: "wait_subscriptions",
            columns: table => new
            {
                wait_id = table.Column<string>(type: "TEXT", nullable: false),
                wait_key = table.Column<string>(type: "TEXT", nullable: false),
                handler_run_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                event_type = table.Column<string>(type: "TEXT", nullable: false),
                filters_json = table.Column<string>(type: "TEXT", nullable: false),
                step_key = table.Column<string>(type: "TEXT", nullable: true),
                item_key = table.Column<string>(type: "TEXT", nullable: true),
                call_identity = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                matched_event_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                resolved_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("PK_wait_subscriptions", x => x.wait_id);
            });

        migrationBuilder.CreateTable(
            name: "work_items",
            columns: table => new
            {
                work_item_id = table.Column<string>(type: "TEXT", nullable: false),
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                primary_project_id = table.Column<string>(type: "TEXT", nullable: false),
                additional_project_ids_json = table.Column<string>(type: "TEXT", nullable: false),
                bot_thread_id = table.Column<string>(type: "TEXT", nullable: false),
                title = table.Column<string>(type: "TEXT", nullable: false),
                summary = table.Column<string>(type: "TEXT", nullable: true),
                state = table.Column<string>(type: "TEXT", nullable: false),
                active_specialist = table.Column<string>(type: "TEXT", nullable: true),
                pr_number = table.Column<int>(type: "INTEGER", nullable: true),
                head_sha = table.Column<string>(type: "TEXT", nullable: true),
                base_sha = table.Column<string>(type: "TEXT", nullable: true),
                owner_epoch = table.Column<long>(type: "INTEGER", nullable: true),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                updated_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_work_items", x => x.work_item_id);
                table.CheckConstraint("ck_work_items_state", "state IN ('open', 'planning', 'in_progress', 'verifying', 'rework', 'blocked', 'needs_you', 'ready_to_merge', 'merged', 'closed', 'cancelled')");
            });

        migrationBuilder.CreateTable(
            name: "workspace_members",
            columns: table => new
            {
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                user_id = table.Column<string>(type: "TEXT", nullable: false),
                role = table.Column<string>(type: "TEXT", nullable: false),
                invited_by = table.Column<string>(type: "TEXT", nullable: true),
                joined_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                removed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_workspace_members", x => new { x.workspace_id, x.user_id });
                table.CheckConstraint("ck_workspace_members_role", "role IN ('owner', 'collaborator', 'viewer')");
            });

        migrationBuilder.CreateTable(
            name: "workspace_projects",
            columns: table => new
            {
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                project_id = table.Column<string>(type: "TEXT", nullable: false),
                added_by = table.Column<string>(type: "TEXT", nullable: false),
                added_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                dot_peer_id = table.Column<string>(type: "TEXT", nullable: false),
                dot_incarnation = table.Column<string>(type: "TEXT", nullable: false),
                dot_seq = table.Column<long>(type: "INTEGER", nullable: false),
                removed_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_workspace_projects", x => new { x.workspace_id, x.project_id });
            });

        migrationBuilder.CreateTable(
            name: "workspaces",
            columns: table => new
            {
                workspace_id = table.Column<string>(type: "TEXT", nullable: false),
                name = table.Column<string>(type: "TEXT", nullable: false),
                owner_user_id = table.Column<string>(type: "TEXT", nullable: false),
                default_accent = table.Column<string>(type: "TEXT", nullable: false),
                created_at_ms = table.Column<long>(type: "INTEGER", nullable: false)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_workspaces", x => x.workspace_id);
            });

        migrationBuilder.CreateTable(
            name: "worktree_leases",
            columns: table => new
            {
                lease_id = table.Column<string>(type: "TEXT", nullable: false),
                worktree_id = table.Column<string>(type: "TEXT", nullable: false),
                holder_id = table.Column<string>(type: "TEXT", nullable: false),
                fence_token = table.Column<long>(type: "INTEGER", nullable: false),
                is_takeover = table.Column<bool>(type: "INTEGER", nullable: false),
                human_user_id = table.Column<string>(type: "TEXT", nullable: true),
                thread_id = table.Column<string>(type: "TEXT", nullable: true),
                authority_term = table.Column<long>(type: "INTEGER", nullable: true),
                acquired_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                expires_at_ms = table.Column<long>(type: "INTEGER", nullable: false),
                released_at_ms = table.Column<long>(type: "INTEGER", nullable: true)
            },
            constraints: table =>
            {
                table.PrimaryKey("pk_worktree_leases", x => x.lease_id);
                table.CheckConstraint("ck_worktree_leases_expiry", "expires_at_ms >= acquired_at_ms");
                table.CheckConstraint("ck_worktree_leases_fence_token", "fence_token > 0");
            });

        migrationBuilder.CreateIndex(
            name: "ix_app_sessions_device",
            table: "app_sessions",
            column: "device_id");

        migrationBuilder.CreateIndex(
            name: "ix_app_sessions_user",
            table: "app_sessions",
            columns: new[] { "user_id", "expires_at_ms" },
            filter: "revoked_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_app_sessions_token_hash",
            table: "app_sessions",
            column: "token_hash",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_approval_records_project_subject",
            table: "approval_records",
            columns: new[] { "project_id", "subject_kind", "subject_ref" });

        migrationBuilder.CreateIndex(
            name: "ix_approval_records_round_key",
            table: "approval_records",
            column: "round_key");

        migrationBuilder.CreateIndex(
            name: "ix_attachment_manifests_digest",
            table: "attachment_manifests",
            column: "content_digest");

        migrationBuilder.CreateIndex(
            name: "ix_attachment_manifests_thread",
            table: "attachment_manifests",
            columns: new[] { "thread_id", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_audit_log_actor",
            table: "audit_log",
            columns: new[] { "actor_user_id", "created_at_ms" },
            filter: "actor_user_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_audit_log_workspace_created",
            table: "audit_log",
            columns: new[] { "workspace_id", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_authority_log_term",
            table: "authority_log",
            columns: new[] { "term", "log_index" });

        migrationBuilder.CreateIndex(
            name: "ux_authority_log_command_id",
            table: "authority_log",
            column: "command_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_authority_terms_open",
            table: "authority_terms",
            column: "term",
            filter: "ended_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_authority_terms_peer",
            table: "authority_terms",
            columns: new[] { "authority_peer_id", "term" });

        migrationBuilder.CreateIndex(
            name: "ix_backup_manifests_peer_incarnation_created",
            table: "backup_manifests",
            columns: new[] { "peer_id", "incarnation", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_base_snapshots_pool_state",
            table: "base_snapshots",
            columns: new[] { "pool_name", "state" });

        migrationBuilder.CreateIndex(
            name: "ux_base_snapshots_stamp_digest",
            table: "base_snapshots",
            column: "stamp_digest",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_budget_reservations_expires_at",
            table: "budget_reservations",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_budget_reservations_project_state",
            table: "budget_reservations",
            columns: new[] { "project_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_calls_handler_run_id",
            table: "calls",
            column: "handler_run_id");

        migrationBuilder.CreateIndex(
            name: "ix_calls_run_step_item",
            table: "calls",
            columns: new[] { "handler_run_id", "step_key", "item_key" });

        migrationBuilder.CreateIndex(
            name: "ix_capability_manifests_subject",
            table: "capability_manifests",
            columns: new[] { "subject_kind", "subject_id" });

        migrationBuilder.CreateIndex(
            name: "ix_check_attempts_round_check_attempt",
            table: "check_attempts",
            columns: new[] { "round_key", "check_name", "attempt" });

        migrationBuilder.CreateIndex(
            name: "ix_checkpoint_gaps_unexcluded",
            table: "checkpoint_gaps",
            column: "thread_id",
            filter: "excluded_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_coalescing_buckets_project_pr_head",
            table: "coalescing_buckets",
            columns: new[] { "project_id", "pr_number", "head_sha" });

        migrationBuilder.CreateIndex(
            name: "ix_coalescing_buckets_state_deadline",
            table: "coalescing_buckets",
            columns: new[] { "state", "max_flush_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_command_receipts_thread_recorded",
            table: "command_receipts",
            columns: new[] { "thread_id", "recorded_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_command_receipts_thread_command",
            table: "command_receipts",
            columns: new[] { "thread_id", "command_id" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_compaction_adoptions_thread_state",
            table: "compaction_adoptions",
            columns: new[] { "thread_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ux_compaction_adoptions_in_flight",
            table: "compaction_adoptions",
            column: "provider_thread_id",
            unique: true,
            filter: "state = 'adopting'");

        migrationBuilder.CreateIndex(
            name: "ix_context_handoffs_thread_state",
            table: "context_handoffs",
            columns: new[] { "thread_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ux_deletion_receipts_sandbox_gen",
            table: "deletion_receipts",
            columns: new[] { "sandbox_id", "sandbox_generation" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_devices_user",
            table: "devices",
            column: "user_id");

        migrationBuilder.CreateIndex(
            name: "ux_devices_push_subscription",
            table: "devices",
            column: "push_subscription_id",
            unique: true,
            filter: "push_subscription_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_drive_conflicts_file",
            table: "drive_conflicts",
            column: "file_id");

        migrationBuilder.CreateIndex(
            name: "ix_drive_conflicts_open",
            table: "drive_conflicts",
            columns: new[] { "project_id", "created_at_ms" },
            filter: "resolved_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_drive_files_project_updated",
            table: "drive_files",
            columns: new[] { "project_id", "updated_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_drive_files_project_path",
            table: "drive_files",
            columns: new[] { "project_id", "path" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_drive_learning_proposals_project_state",
            table: "drive_learning_proposals",
            columns: new[] { "project_id", "state", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_drive_revisions_project_path",
            table: "drive_revisions",
            columns: new[] { "project_id", "path", "version" });

        migrationBuilder.CreateIndex(
            name: "ux_effect_attempts_effect_number",
            table: "effect_attempts",
            columns: new[] { "effect_id", "attempt_number" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_effects_project_kind",
            table: "effects",
            columns: new[] { "project_id", "effect_kind" });

        migrationBuilder.CreateIndex(
            name: "ix_effects_state_updated",
            table: "effects",
            columns: new[] { "effect_state", "updated_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_effects_intent_key",
            table: "effects",
            column: "intent_key",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_evacuation_acks_manifest_id",
            table: "evacuation_acks",
            column: "manifest_id");

        migrationBuilder.CreateIndex(
            name: "ix_evacuation_acks_sandbox_gen",
            table: "evacuation_acks",
            columns: new[] { "sandbox_id", "sandbox_generation" });

        migrationBuilder.CreateIndex(
            name: "ux_evacuation_manifests_sandbox_gen_digest",
            table: "evacuation_manifests",
            columns: new[] { "sandbox_id", "sandbox_generation", "manifest_digest" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_evidence_records_head_policy",
            table: "evidence_records",
            columns: new[] { "head_sha", "policy_digest" });

        migrationBuilder.CreateIndex(
            name: "ix_evidence_records_round_subject",
            table: "evidence_records",
            columns: new[] { "round_key", "kind", "subject", "attempt" });

        migrationBuilder.CreateIndex(
            name: "ix_handler_runs_event_id",
            table: "handler_runs",
            column: "event_id");

        migrationBuilder.CreateIndex(
            name: "ix_handler_runs_handler_started",
            table: "handler_runs",
            columns: new[] { "handler_id", "started_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_handler_runs_status",
            table: "handler_runs",
            column: "status");

        migrationBuilder.CreateIndex(
            name: "ix_handler_versions_script_digest",
            table: "handler_versions",
            column: "script_digest");

        migrationBuilder.CreateIndex(
            name: "ux_handler_versions_handler_version",
            table: "handler_versions",
            columns: new[] { "handler_id", "version" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_handlers_project_name",
            table: "handlers",
            columns: new[] { "project_id", "name" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_handoff_deliveries_handoff_state",
            table: "handoff_deliveries",
            columns: new[] { "handoff_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_handoff_deliveries_thread_state",
            table: "handoff_deliveries",
            columns: new[] { "thread_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ux_import_receipts_source",
            table: "import_receipts",
            columns: new[] { "source_kind", "source_ref" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_import_receipts_transfer",
            table: "import_receipts",
            columns: new[] { "transfer_id", "package_digest" },
            unique: true,
            filter: "transfer_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_inbox_receipts_received_at",
            table: "inbox_receipts",
            column: "received_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_inbox_receipts_webhook_id",
            table: "inbox_receipts",
            column: "webhook_id");

        migrationBuilder.CreateIndex(
            name: "ix_invites_workspace_expiry",
            table: "invites",
            columns: new[] { "workspace_id", "expires_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_invites_token_hash",
            table: "invites",
            column: "token_hash",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_journal_generations_open",
            table: "journal_generations",
            column: "thread_id",
            unique: true,
            filter: "state = 'open'");

        migrationBuilder.CreateIndex(
            name: "ux_journal_refs_frame",
            table: "journal_refs",
            column: "frame_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_lifecycle_holds_expires_at",
            table: "lifecycle_holds",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_lifecycle_holds_sandbox_state",
            table: "lifecycle_holds",
            columns: new[] { "sandbox_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_mcp_oauth_grants_refresh_authority",
            table: "mcp_oauth_grants",
            column: "refresh_authority_peer_id");

        migrationBuilder.CreateIndex(
            name: "ix_mcp_oauth_grants_server_id",
            table: "mcp_oauth_grants",
            column: "server_id");

        migrationBuilder.CreateIndex(
            name: "ux_mcp_servers_global",
            table: "mcp_servers",
            columns: new[] { "scope", "name" },
            unique: true,
            filter: "scope_id IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_mcp_servers_scoped",
            table: "mcp_servers",
            columns: new[] { "scope", "scope_id", "name" },
            unique: true,
            filter: "scope_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_merge_intents_repo_base_status",
            table: "merge_intents",
            columns: new[] { "repository_id", "base_branch", "status" });

        migrationBuilder.CreateIndex(
            name: "ix_merge_intents_round_key",
            table: "merge_intents",
            column: "round_key");

        migrationBuilder.CreateIndex(
            name: "ux_merge_intents_request_id",
            table: "merge_intents",
            column: "request_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_model_profiles_provider_active",
            table: "model_profiles",
            columns: new[] { "provider", "active" });

        migrationBuilder.CreateIndex(
            name: "ix_native_heads_session",
            table: "native_heads",
            columns: new[] { "instance_id", "native_session_id" });

        migrationBuilder.CreateIndex(
            name: "ix_needs_you_project_state",
            table: "needs_you",
            columns: new[] { "project_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_needs_you_thread_id",
            table: "needs_you",
            column: "thread_id");

        migrationBuilder.CreateIndex(
            name: "ix_needs_you_ws_state_created",
            table: "needs_you",
            columns: new[] { "workspace_id", "state", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_needs_you_claims_expires_at",
            table: "needs_you_claims",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ux_needs_you_claims_request_id",
            table: "needs_you_claims",
            column: "request_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_oplog_entity",
            table: "oplog",
            columns: new[] { "entity_type", "entity_id", "hlc" });

        migrationBuilder.CreateIndex(
            name: "ix_oplog_hlc",
            table: "oplog",
            column: "hlc");

        migrationBuilder.CreateIndex(
            name: "ix_oplog_quarantined",
            table: "oplog",
            column: "received_at_ms",
            filter: "quarantined = 1");

        migrationBuilder.CreateIndex(
            name: "ix_peer_cursors_origin",
            table: "peer_cursors",
            columns: new[] { "origin_peer_id", "origin_incarnation", "contiguous_seq" });

        migrationBuilder.CreateIndex(
            name: "ix_peers_active",
            table: "peers",
            columns: new[] { "peer_id", "last_seen_at_ms" },
            filter: "retired_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_peers_role",
            table: "peers",
            column: "role");

        migrationBuilder.CreateIndex(
            name: "ix_placement_reservations_expires_at",
            table: "placement_reservations",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_placement_reservations_project_thread",
            table: "placement_reservations",
            columns: new[] { "project_id", "thread_id" });

        migrationBuilder.CreateIndex(
            name: "ix_placement_reservations_sandbox_state",
            table: "placement_reservations",
            columns: new[] { "sandbox_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_policy_versions_policy_digest",
            table: "policy_versions",
            column: "policy_digest");

        migrationBuilder.CreateIndex(
            name: "ux_policy_versions_project_version",
            table: "policy_versions",
            columns: new[] { "project_id", "version" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_project_bots_project_id",
            table: "project_bots",
            column: "project_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_projects_updated",
            table: "projects",
            column: "updated_at_ms",
            filter: "archived_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_protected_path_sets_project_version",
            table: "protected_path_sets",
            columns: new[] { "project_id", "version" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_provider_accounts_owner_ref",
            table: "provider_accounts",
            columns: new[] { "owner_user_id", "provider_kind", "external_account_ref" },
            unique: true,
            filter: "owner_user_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ux_provider_accounts_shared_ref",
            table: "provider_accounts",
            columns: new[] { "provider_kind", "external_account_ref" },
            unique: true,
            filter: "owner_user_id IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_provider_grants_account",
            table: "provider_grants",
            column: "provider_account_id");

        migrationBuilder.CreateIndex(
            name: "ix_provider_grants_grantee",
            table: "provider_grants",
            columns: new[] { "grantee", "provider_account_id" },
            filter: "revoked_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_provider_instances_global_name",
            table: "provider_instances",
            column: "name",
            unique: true,
            filter: "project_id IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_provider_instances_project_name",
            table: "provider_instances",
            columns: new[] { "project_id", "name" },
            unique: true,
            filter: "project_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_provider_profiles_effective_from",
            table: "provider_profiles",
            columns: new[] { "provider", "effective_from_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_provider_profiles_provider_endpoint_version",
            table: "provider_profiles",
            columns: new[] { "provider", "endpoint", "version" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_provider_sessions_thread",
            table: "provider_sessions",
            columns: new[] { "thread_id", "owner_epoch" });

        migrationBuilder.CreateIndex(
            name: "ix_provider_threads_thread_state",
            table: "provider_threads",
            columns: new[] { "thread_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_provider_turns_thread",
            table: "provider_turns",
            columns: new[] { "thread_id", "started_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_provider_turns_attempt_ordinal",
            table: "provider_turns",
            columns: new[] { "attempt_id", "ordinal" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_push_subscriptions_user_device",
            table: "push_subscriptions",
            columns: new[] { "user_id", "device_id" });

        migrationBuilder.CreateIndex(
            name: "ux_push_subscriptions_endpoint",
            table: "push_subscriptions",
            column: "endpoint",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_quota_leases_account_state",
            table: "quota_leases",
            columns: new[] { "provider_account_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_quota_leases_expires_at",
            table: "quota_leases",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_quota_leases_peer_state",
            table: "quota_leases",
            columns: new[] { "peer_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_repositories_project",
            table: "repositories",
            column: "project_id");

        migrationBuilder.CreateIndex(
            name: "ux_repositories_host_owner_name",
            table: "repositories",
            columns: new[] { "host", "owner", "name" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_restore_drills_backup_manifest_id",
            table: "restore_drills",
            column: "backup_manifest_id");

        migrationBuilder.CreateIndex(
            name: "ix_restore_drills_executed_at",
            table: "restore_drills",
            column: "executed_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_review_findings_head_sha",
            table: "review_findings",
            column: "head_sha");

        migrationBuilder.CreateIndex(
            name: "ix_review_findings_round_triage_severity",
            table: "review_findings",
            columns: new[] { "round_key", "triage", "severity" });

        migrationBuilder.CreateIndex(
            name: "ix_routing_decisions_event_id",
            table: "routing_decisions",
            column: "event_id");

        migrationBuilder.CreateIndex(
            name: "ix_routing_decisions_project_time",
            table: "routing_decisions",
            columns: new[] { "project_id", "decided_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_run_attempts_thread",
            table: "run_attempts",
            columns: new[] { "thread_id", "started_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_run_attempts_run_number",
            table: "run_attempts",
            columns: new[] { "run_id", "attempt_number" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_run_facts_project_time",
            table: "run_facts",
            columns: new[] { "project_id", "recorded_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_run_facts_provider_model",
            table: "run_facts",
            columns: new[] { "provider", "model_id" });

        migrationBuilder.CreateIndex(
            name: "ix_run_facts_run_id",
            table: "run_facts",
            column: "run_id");

        migrationBuilder.CreateIndex(
            name: "ix_runs_active",
            table: "runs",
            columns: new[] { "status", "updated_at_ms" },
            filter: "status IN ('queued', 'running')");

        migrationBuilder.CreateIndex(
            name: "ix_runs_thread_created",
            table: "runs",
            columns: new[] { "thread_id", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_sandbox_intents_sandbox_state",
            table: "sandbox_intents",
            columns: new[] { "sandbox_id", "state" });

        migrationBuilder.CreateIndex(
            name: "ux_sandbox_intents_idempotency_key",
            table: "sandbox_intents",
            column: "idempotency_key",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_sandboxes_pool_state",
            table: "sandboxes",
            columns: new[] { "pool", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_sandboxes_trust_group_state",
            table: "sandboxes",
            columns: new[] { "trust_group", "state" });

        migrationBuilder.CreateIndex(
            name: "ux_sandboxes_external_id",
            table: "sandboxes",
            column: "external_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_secret_grants_expires_at",
            table: "secret_grants",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_secret_grants_peer_project_run",
            table: "secret_grants",
            columns: new[] { "peer_id", "project_id", "run_id" });

        migrationBuilder.CreateIndex(
            name: "ix_secret_grants_secret_id",
            table: "secret_grants",
            column: "secret_id");

        migrationBuilder.CreateIndex(
            name: "ix_secret_request_bindings_expires_at",
            table: "secret_request_bindings",
            column: "expires_at_ms");

        migrationBuilder.CreateIndex(
            name: "ix_secret_request_bindings_request_id",
            table: "secret_request_bindings",
            column: "request_id");

        migrationBuilder.CreateIndex(
            name: "ux_secret_request_bindings_ref_hash",
            table: "secret_request_bindings",
            column: "ref_hash",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_secrets_key_id",
            table: "secrets",
            column: "key_id");

        migrationBuilder.CreateIndex(
            name: "ux_secrets_global",
            table: "secrets",
            columns: new[] { "scope", "name" },
            unique: true,
            filter: "scope_id IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_secrets_scoped",
            table: "secrets",
            columns: new[] { "scope", "scope_id", "name" },
            unique: true,
            filter: "scope_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_shared_snapshots_workspace",
            table: "shared_snapshots",
            columns: new[] { "workspace_id", "created_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_shared_snapshots_hmac_digest",
            table: "shared_snapshots",
            column: "hmac_digest",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_skills_digest",
            table: "skills",
            column: "digest");

        migrationBuilder.CreateIndex(
            name: "ux_skills_global",
            table: "skills",
            columns: new[] { "origin", "name" },
            unique: true,
            filter: "scope_id IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_skills_scoped",
            table: "skills",
            columns: new[] { "origin", "scope_id", "name" },
            unique: true,
            filter: "scope_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ux_snapshot_generations_snapshot_id",
            table: "snapshot_generations",
            column: "snapshot_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_stacked_pr_chains_project_repo",
            table: "stacked_pr_chains",
            columns: new[] { "project_id", "repository_id" });

        migrationBuilder.CreateIndex(
            name: "ux_stacked_pr_chains_work_item_id",
            table: "stacked_pr_chains",
            column: "work_item_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_task_folders_sandbox_path",
            table: "task_folders",
            columns: new[] { "sandbox_id", "folder_path" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_thread_owners_peer_current",
            table: "thread_owners",
            column: "owner_peer_id",
            filter: "superseded_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_thread_owners_current",
            table: "thread_owners",
            column: "thread_id",
            unique: true,
            filter: "superseded_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ux_thread_transfers_command",
            table: "thread_transfers",
            column: "command_id",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_thread_transfers_in_flight",
            table: "thread_transfers",
            column: "thread_id",
            unique: true,
            filter: "state NOT IN ('source_retired', 'rolled_back', 'failed')");

        migrationBuilder.CreateIndex(
            name: "ix_threads_parent",
            table: "threads",
            column: "parent_thread_id",
            filter: "parent_thread_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ix_threads_project_visibility_updated",
            table: "threads",
            columns: new[] { "project_id", "visibility", "updated_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_threads_work_item",
            table: "threads",
            column: "work_item_id",
            filter: "work_item_id IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ux_users_handle",
            table: "users",
            column: "handle",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_users_netbird_user_ref",
            table: "users",
            column: "netbird_user_ref",
            unique: true,
            filter: "netbird_user_ref IS NOT NULL");

        migrationBuilder.CreateIndex(
            name: "ux_vault_key_generations_generation",
            table: "vault_key_generations",
            column: "generation",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_verification_rounds_head_base_policy",
            table: "verification_rounds",
            columns: new[] { "head_sha", "base_sha", "policy_digest" });

        migrationBuilder.CreateIndex(
            name: "ix_verification_rounds_repo_pr",
            table: "verification_rounds",
            columns: new[] { "project_id", "repository_id", "pr_number" });

        migrationBuilder.CreateIndex(
            name: "ix_verification_rounds_state",
            table: "verification_rounds",
            column: "state");

        migrationBuilder.CreateIndex(
            name: "ix_wait_subscriptions_event_state",
            table: "wait_subscriptions",
            columns: new[] { "event_type", "state" });

        migrationBuilder.CreateIndex(
            name: "ix_wait_subscriptions_handler_run_id",
            table: "wait_subscriptions",
            column: "handler_run_id");

        migrationBuilder.CreateIndex(
            name: "ix_wait_subscriptions_state_expires",
            table: "wait_subscriptions",
            columns: new[] { "state", "expires_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ux_wait_subscriptions_wait_key",
            table: "wait_subscriptions",
            column: "wait_key",
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ix_work_items_bot",
            table: "work_items",
            column: "bot_thread_id");

        migrationBuilder.CreateIndex(
            name: "ix_work_items_project_state_updated",
            table: "work_items",
            columns: new[] { "primary_project_id", "state", "updated_at_ms" });

        migrationBuilder.CreateIndex(
            name: "ix_workspace_members_user",
            table: "workspace_members",
            column: "user_id",
            filter: "removed_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_workspace_projects_project",
            table: "workspace_projects",
            column: "project_id",
            filter: "removed_at_ms IS NULL");

        migrationBuilder.CreateIndex(
            name: "ix_workspaces_owner",
            table: "workspaces",
            column: "owner_user_id");

        migrationBuilder.CreateIndex(
            name: "ux_worktree_leases_fence",
            table: "worktree_leases",
            columns: new[] { "worktree_id", "fence_token" },
            unique: true);

        migrationBuilder.CreateIndex(
            name: "ux_worktree_leases_live",
            table: "worktree_leases",
            column: "worktree_id",
            unique: true,
            filter: "released_at_ms IS NULL");

        // D05 queue.sql and D06 ui_outbox (raw STRICT tables), then noe_schema_meta + PRAGMA user_version.
        CreateRawSchema(migrationBuilder);
    }

    /// <inheritdoc />
    protected override void Down(MigrationBuilder migrationBuilder)
    {
        DropRawSchema(migrationBuilder);

        migrationBuilder.DropTable(
            name: "app_sessions");

        migrationBuilder.DropTable(
            name: "approval_records");

        migrationBuilder.DropTable(
            name: "attachment_manifests");

        migrationBuilder.DropTable(
            name: "audit_log");

        migrationBuilder.DropTable(
            name: "authority_log");

        migrationBuilder.DropTable(
            name: "authority_terms");

        migrationBuilder.DropTable(
            name: "backup_manifests");

        migrationBuilder.DropTable(
            name: "base_snapshots");

        migrationBuilder.DropTable(
            name: "budget_reservations");

        migrationBuilder.DropTable(
            name: "calls");

        migrationBuilder.DropTable(
            name: "capability_manifests");

        migrationBuilder.DropTable(
            name: "check_attempts");

        migrationBuilder.DropTable(
            name: "checkpoint_gaps");

        migrationBuilder.DropTable(
            name: "checkpoints");

        migrationBuilder.DropTable(
            name: "coalescing_buckets");

        migrationBuilder.DropTable(
            name: "command_receipts");

        migrationBuilder.DropTable(
            name: "compaction_adoptions");

        migrationBuilder.DropTable(
            name: "context_handoffs");

        migrationBuilder.DropTable(
            name: "deletion_receipts");

        migrationBuilder.DropTable(
            name: "devices");

        migrationBuilder.DropTable(
            name: "drive_conflicts");

        migrationBuilder.DropTable(
            name: "drive_files");

        migrationBuilder.DropTable(
            name: "drive_learning_proposals");

        migrationBuilder.DropTable(
            name: "drive_revisions");

        migrationBuilder.DropTable(
            name: "effect_attempts");

        migrationBuilder.DropTable(
            name: "effects");

        migrationBuilder.DropTable(
            name: "evacuation_acks");

        migrationBuilder.DropTable(
            name: "evacuation_manifests");

        migrationBuilder.DropTable(
            name: "evidence_records");

        migrationBuilder.DropTable(
            name: "grant_generations");

        migrationBuilder.DropTable(
            name: "handler_runs");

        migrationBuilder.DropTable(
            name: "handler_versions");

        migrationBuilder.DropTable(
            name: "handlers");

        migrationBuilder.DropTable(
            name: "handoff_deliveries");

        migrationBuilder.DropTable(
            name: "hlc_state");

        migrationBuilder.DropTable(
            name: "import_receipts");

        migrationBuilder.DropTable(
            name: "inbox_receipts");

        migrationBuilder.DropTable(
            name: "invites");

        migrationBuilder.DropTable(
            name: "journal_generations");

        migrationBuilder.DropTable(
            name: "journal_refs");

        migrationBuilder.DropTable(
            name: "lifecycle_holds");

        migrationBuilder.DropTable(
            name: "mcp_oauth_grants");

        migrationBuilder.DropTable(
            name: "mcp_servers");

        migrationBuilder.DropTable(
            name: "merge_intents");

        migrationBuilder.DropTable(
            name: "model_profiles");

        migrationBuilder.DropTable(
            name: "native_heads");

        migrationBuilder.DropTable(
            name: "needs_you");

        migrationBuilder.DropTable(
            name: "needs_you_claims");

        migrationBuilder.DropTable(
            name: "noe_schema_meta");

        migrationBuilder.DropTable(
            name: "oplog");

        migrationBuilder.DropTable(
            name: "peer_cursors");

        migrationBuilder.DropTable(
            name: "peers");

        migrationBuilder.DropTable(
            name: "placement_reservations");

        migrationBuilder.DropTable(
            name: "policy_versions");

        migrationBuilder.DropTable(
            name: "project_bots");

        migrationBuilder.DropTable(
            name: "projects");

        migrationBuilder.DropTable(
            name: "protected_path_sets");

        migrationBuilder.DropTable(
            name: "provider_accounts");

        migrationBuilder.DropTable(
            name: "provider_grants");

        migrationBuilder.DropTable(
            name: "provider_instances");

        migrationBuilder.DropTable(
            name: "provider_profiles");

        migrationBuilder.DropTable(
            name: "provider_sessions");

        migrationBuilder.DropTable(
            name: "provider_threads");

        migrationBuilder.DropTable(
            name: "provider_turns");

        migrationBuilder.DropTable(
            name: "push_subscriptions");

        migrationBuilder.DropTable(
            name: "quota_leases");

        migrationBuilder.DropTable(
            name: "repositories");

        migrationBuilder.DropTable(
            name: "restore_drills");

        migrationBuilder.DropTable(
            name: "review_findings");

        migrationBuilder.DropTable(
            name: "routing_decisions");

        migrationBuilder.DropTable(
            name: "run_attempts");

        migrationBuilder.DropTable(
            name: "run_facts");

        migrationBuilder.DropTable(
            name: "runs");

        migrationBuilder.DropTable(
            name: "sandbox_intents");

        migrationBuilder.DropTable(
            name: "sandboxes");

        migrationBuilder.DropTable(
            name: "secret_grants");

        migrationBuilder.DropTable(
            name: "secret_request_bindings");

        migrationBuilder.DropTable(
            name: "secrets");

        migrationBuilder.DropTable(
            name: "shared_snapshots");

        migrationBuilder.DropTable(
            name: "skill_pins");

        migrationBuilder.DropTable(
            name: "skills");

        migrationBuilder.DropTable(
            name: "snapshot_dependencies");

        migrationBuilder.DropTable(
            name: "snapshot_generations");

        migrationBuilder.DropTable(
            name: "stacked_pr_chains");

        migrationBuilder.DropTable(
            name: "task_folders");

        migrationBuilder.DropTable(
            name: "thread_owners");

        migrationBuilder.DropTable(
            name: "thread_transfers");

        migrationBuilder.DropTable(
            name: "threads");

        migrationBuilder.DropTable(
            name: "user_notes");

        migrationBuilder.DropTable(
            name: "users");

        migrationBuilder.DropTable(
            name: "vault_key_generations");

        migrationBuilder.DropTable(
            name: "verification_rounds");

        migrationBuilder.DropTable(
            name: "wait_subscriptions");

        migrationBuilder.DropTable(
            name: "work_items");

        migrationBuilder.DropTable(
            name: "workspace_members");

        migrationBuilder.DropTable(
            name: "workspace_projects");

        migrationBuilder.DropTable(
            name: "workspaces");

        migrationBuilder.DropTable(
            name: "worktree_leases");
    }
}
