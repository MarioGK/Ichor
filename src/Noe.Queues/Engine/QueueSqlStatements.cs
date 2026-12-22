namespace Noe.Queues.Engine;

public static class QueueSqlStatements
{
    public const string Enqueue = """
        INSERT INTO queue_items (
          seq, queue_name, lane, priority, ordering_key, idempotency_key,
          payload_json, payload_digest, visible_at_ms, max_attempts,
          authority_term, actor_user_id, run_as, correlation_id,
          created_at_ms, updated_at_ms
        )
        VALUES (
          @seq, @q, @lane, @prio, @okey, @idem,
          @payload, @digest, @visible, @max,
          @term, @actor, @runAs, @corr,
          @now, @now
        )
        ON CONFLICT (queue_name, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        RETURNING id, seq, lane, payload_digest;
        """;

    public const string LookupByIdempotencyKey = """
        SELECT id, seq, lane, payload_digest
        FROM queue_items
        WHERE queue_name = @q AND idempotency_key = @idem;
        """;

    public const string LookupActiveDedupeReceipt = """
        SELECT payload_digest, outcome, result_ref, created_at_ms, expires_at_ms
        FROM dedupe_receipts
        WHERE scope = @scope AND key = @key AND expires_at_ms > @now;
        """;

    public const string Dequeue = """
        UPDATE queue_items
        SET status = 'leased',
            lease_owner = @owner,
            lease_token = @token,
            lease_expires_ms = @lease_expires_ms,
            attempts = attempts + 1,
            updated_at_ms = @now
        WHERE id IN (
          SELECT q.id FROM queue_items AS q
          WHERE q.queue_name = @q
            AND q.status = 'ready'
            AND q.lane = @lane
            AND q.visible_at_ms <= @now
            AND (q.ordering_key IS NULL OR (
              NOT EXISTS (
                SELECT 1 FROM queue_items AS l
                WHERE l.queue_name = q.queue_name
                  AND l.ordering_key = q.ordering_key
                  AND l.status = 'leased'
              )
              AND q.seq = (
                SELECT MIN(h.seq) FROM queue_items AS h
                WHERE h.queue_name = q.queue_name
                  AND h.ordering_key = q.ordering_key
                  AND h.status IN ('ready','leased')
              )
            ))
          ORDER BY q.priority DESC, q.seq ASC
          LIMIT @batch
        )
        RETURNING id, seq, priority, ordering_key, idempotency_key,
                  payload_json, payload_digest, attempts, max_attempts,
                  authority_term, actor_user_id, run_as, correlation_id;
        """;

    public const string Ack = """
        UPDATE queue_items
        SET status = 'done',
            lease_owner = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE id = @id AND status = 'leased' AND lease_token = @token AND lease_expires_ms > @now
        RETURNING id, queue_name, ordering_key;
        """;

    public const string Nack = """
        UPDATE queue_items
        SET status = CASE WHEN @permanent = 1 OR attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
            visible_at_ms = @visible_at_ms,
            last_error = @error,
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE id = @id AND status = 'leased' AND lease_token = @token AND lease_expires_ms > @now
        RETURNING id, status, queue_name, lane, ordering_key;
        """;

    public const string Extend = """
        UPDATE queue_items
        SET lease_expires_ms = @lease_expires_ms,
            updated_at_ms = @now
        WHERE id = @id AND status = 'leased' AND lease_token = @token AND lease_expires_ms > @now
        RETURNING id;
        """;

    public const string CancelByKey = """
        UPDATE queue_items
        SET status = 'cancelled',
            updated_at_ms = @now
        WHERE queue_name = @q AND idempotency_key = @idem AND status = 'ready'
        RETURNING id, seq, lane, ordering_key;
        """;

    public const string RecoverExpiredLeases = """
        UPDATE queue_items
        SET status = CASE WHEN attempts >= max_attempts THEN 'dead' ELSE 'ready' END,
            visible_at_ms = @now,
            last_error = 'lease_expired',
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE status = 'leased' AND lease_expires_ms <= @now
        RETURNING id, queue_name, lane, status, ordering_key;
        """;

    public const string SelectEligibleGroupHead = """
        SELECT h.id, h.seq, h.lane, h.status, h.visible_at_ms
        FROM queue_items AS h
        WHERE h.queue_name = @q
          AND h.ordering_key = @okey
          AND h.ordering_key IS NOT NULL
          AND h.status IN ('ready','leased')
          AND NOT EXISTS (
            SELECT 1 FROM queue_items AS l
            WHERE l.queue_name = @q
              AND l.ordering_key = @okey
              AND l.ordering_key IS NOT NULL
              AND l.status = 'leased'
          )
        ORDER BY h.seq ASC
        LIMIT 1;
        """;

    public const string PurgeCompleted = """
        DELETE FROM queue_items
        WHERE id IN (
          SELECT id FROM queue_items
          WHERE status IN ('done','cancelled') AND updated_at_ms < @cutoff
          LIMIT @limit
        )
        RETURNING id, queue_name, idempotency_key, payload_digest, status, created_at_ms;
        """;

    public const string UpsertDedupeReceipt = """
        INSERT INTO dedupe_receipts (scope, key, payload_digest, outcome, result_ref, created_at_ms, expires_at_ms)
        VALUES (@scope, @key, @digest, @outcome, @result_ref, @created_at_ms, @expires_at_ms)
        ON CONFLICT (scope, key) DO UPDATE
        SET payload_digest = excluded.payload_digest,
            outcome = excluded.outcome,
            result_ref = excluded.result_ref,
            created_at_ms = excluded.created_at_ms,
            expires_at_ms = excluded.expires_at_ms
        WHERE dedupe_receipts.expires_at_ms <= @now;
        """;

    public const string PurgeExpiredDedupeReceipts = """
        DELETE FROM dedupe_receipts
        WHERE expires_at_ms <= @now;
        """;

    public const string ReplayDeadLetter = """
        UPDATE queue_items
        SET status = 'ready',
            attempts = 0,
            visible_at_ms = @visible_at_ms,
            last_error = NULL,
            lease_owner = NULL,
            lease_token = NULL,
            lease_expires_ms = NULL,
            updated_at_ms = @now
        WHERE id = @id AND status = 'dead'
        RETURNING queue_name, lane, ordering_key;
        """;

    public const string ListDeadLetters = """
        SELECT id, seq, queue_name, lane, payload_json, payload_digest,
               attempts, max_attempts, last_error, ordering_key, idempotency_key,
               created_at_ms, updated_at_ms
        FROM queue_items
        WHERE queue_name = @q AND status = 'dead'
        ORDER BY updated_at_ms DESC, id DESC
        LIMIT @limit;
        """;

    public const string GetDeadLetterById = """
        SELECT id, seq, queue_name, lane, payload_json, payload_digest,
               attempts, max_attempts, last_error, ordering_key, idempotency_key,
               created_at_ms, updated_at_ms
        FROM queue_items
        WHERE id = @id AND status = 'dead';
        """;

    public const string QueryEarliestDeadlines = """
        SELECT
          (SELECT MIN(visible_at_ms) FROM queue_items WHERE status = 'ready' AND visible_at_ms > @now),
          (SELECT MIN(lease_expires_ms) FROM queue_items WHERE status = 'leased');
        """;

    public const string CheckQueueTableExists = """
        SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_items' LIMIT 1;
        """;

    public const string SelectLeaseTokenHighWater = """
        SELECT result_ref FROM dedupe_receipts WHERE scope = @scope AND key = @key;
        """;

    public const string UpsertLeaseTokenHighWater = """
        INSERT INTO dedupe_receipts (scope, key, payload_digest, outcome, result_ref, created_at_ms, expires_at_ms)
        VALUES (@scope, @key, @digest, 'meta', @hwm, @now, @max_expires)
        ON CONFLICT (scope, key) DO UPDATE
        SET result_ref = excluded.result_ref,
            created_at_ms = excluded.created_at_ms,
            expires_at_ms = excluded.expires_at_ms;
        """;
}
