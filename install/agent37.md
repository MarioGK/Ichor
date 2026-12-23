# Make an Agent 37 sandbox a worker

1. Prepare a glibc Linux template with a dedicated worker account, systemd
   user manager with lingering, curl, coreutils, Git, Caddy 2, the provider
   CLIs and [agent.sh](agent.sh). Keep credentials out of snapshots.
2. Reserve budget, then create the instance with `POST /v1/instances` and a
   stable Idempotency-Key. Save the returned instance ID before retrying.
   For an existing sleeping worker use `POST /v1/instances/{id}/start`.
3. Deliver a unique worker token through a private file on the guest, owned
   by the worker with mode 0600. As that user, run the following at first boot.

   ```sh
   bash /opt/noe/agent.sh --brain https://noe.mariogk.com --role workers \
     --token-file /run/noe/token && rm -- /run/noe/token
   ```

   The wrapper starts Caddy on 127.0.0.1:8791. Allow outbound HTTPS to the
   brain, GitHub releases and provider services. No inbound port is needed.
   Keep the Agent 37 management key outside the guest. Never put a token in
   an exec request. The old bootstrap used a one-time ticket and cleared
   `NOE_BOOTSTRAP_TOKEN` via PATCH after redemption. That requires a ticket
   exchange service and cannot substitute for a worker token here.
4. Check that the worker appears authenticated, catches up on outstanding
   events and reports a signed-in provider before scheduling work. Drain it
   before `POST /v1/instances/{id}/sleep`. Revoke the token when deleting it.
