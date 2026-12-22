using System.Data.Common;
using System.Runtime.InteropServices;
using Noe.Abstractions.Mesh;
using Noe.Contracts.Mesh;
using Noe.Mesh.Transport;
using Noe.Primitives;

namespace Noe.Mesh.Replication;

public sealed partial class JournalAttachmentReplicator
{
    /// <summary>
    /// Handles a single incoming <see cref="PeerStream.Journals"/> envelope (both RPC requests and responses).
    /// </summary>
    public async ValueTask HandleEnvelopeAsync(
        PeerEnvelope envelope,
        IPeerTransport replyTransport,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(envelope);
        ArgumentNullException.ThrowIfNull(replyTransport);

        if (envelope.Stream != PeerStream.Journals)
            return;

        if (!JournalReplicationCodec.TryDecode(envelope.Payload, out var decoded, out _) || decoded is null)
            return;

        // If this is a response matching a pending outbound RPC, resolve it immediately.
        if (decoded.Kind is
            ReplicationMessageKind.QueryTipResponse or
            ReplicationMessageKind.PutChunkResponse or
            ReplicationMessageKind.CheckAttachmentsResponse or
            ReplicationMessageKind.PutAttachmentResponse)
        {
            if (_pendingRpcs.TryRemove(decoded.Header.CorrelationId, out var tcs))
                tcs.TrySetResult(decoded);
            return;
        }

        // Otherwise handle inbound request and send back the correlated response.
        object? attempt = decoded.Kind == ReplicationMessageKind.PutChunkRequest ? new object() : null;
        ReplicationMessageKind respKind;
        ReplicationHeader respHeader;
        try
        {
            (respKind, respHeader) = await HandleRequestAsync(decoded, attempt, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (
            decoded.Kind is ReplicationMessageKind.QueryTipRequest or ReplicationMessageKind.PutChunkRequest &&
            ex is IOException or InvalidDataException or UnauthorizedAccessException or DbException
                or ArgumentException or InvalidOperationException or FormatException or OverflowException)
        {
            // Isolate storage failures to this RPC. Do not expose local paths to the peer.
            respKind = decoded.Kind == ReplicationMessageKind.QueryTipRequest
                ? ReplicationMessageKind.QueryTipResponse : ReplicationMessageKind.PutChunkResponse;
            respHeader = new ReplicationHeader(decoded.Header.CorrelationId,
                Error: new NoeError(NoeErrorCode.Conflict, "Unable to recover or access the requested journal."));
        }

        try
        {
            var payload = JournalReplicationCodec.Encode(respKind, respHeader);
            var replyEnvelope = new PeerEnvelope(
                Sender: replyTransport.Remote,
                AuthorityTerm: envelope.AuthorityTerm,
                ConnectionGeneration: Math.Max(1, replyTransport.ConnectionGeneration),
                Stream: PeerStream.Journals,
                Seq: 1,
                Ack: 0,
                DedupeKey: RequestId.New(),
                Payload: payload);

            await replyTransport.SendAsync(replyEnvelope, ct).ConfigureAwait(false);
        }
        catch when (attempt is not null && respHeader.StagedByteEnd is not null)
        {
            var thread = decoded.Header.Ownership!.ThreadId;
            var gate = GetThreadGate(thread);
            await gate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
            try
            {
                _history.DiscardIdlePrefix(thread, attempt);
            }
            finally
            {
                gate.Release();
            }
            throw;
        }
    }

    /// <summary>
    /// Pumps <see cref="PeerStream.Journals"/> envelopes from <paramref name="transport"/>
    /// into <see cref="HandleEnvelopeAsync"/> until cancelled or the transport closes.
    /// </summary>
    public async Task RunPumpAsync(IPeerTransport transport, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(transport);
        if (transport is LogicalPeerTransport logicalTransport)
        {
            await foreach (var envelope in logicalTransport.ReceiveStreamAsync(PeerStream.Journals, ct).ConfigureAwait(false))
                await HandleEnvelopeAsync(envelope, transport, ct).ConfigureAwait(false);
            return;
        }

        await foreach (var envelope in transport.ReceiveAsync(ct).ConfigureAwait(false))
        {
            if (envelope.Stream == PeerStream.Journals)
                await HandleEnvelopeAsync(envelope, transport, ct).ConfigureAwait(false);
        }
    }

    private async ValueTask<(ReplicationMessageKind Kind, ReplicationHeader Header)> HandleRequestAsync(
        DecodedReplicationMessage message,
        object? stagingAttempt,
        CancellationToken ct)
    {
        var corr = message.Header.CorrelationId;
        switch (message.Kind)
        {
            case ReplicationMessageKind.QueryTipRequest:
            {
                if (message.Header.Ownership is not { } ownership || message.Header.Generation is not { } gen)
                {
                    return (
                        ReplicationMessageKind.QueryTipResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Missing ownership or generation.")));
                }

                var threadGate = GetThreadGate(ownership.ThreadId);
                await threadGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    if (TryGetExpectedGeneration(ownership.ThreadId, out var pinned) && gen != pinned)
                    {
                        return (
                            ReplicationMessageKind.QueryTipResponse,
                            new ReplicationHeader(
                                corr,
                                Error: new NoeError(
                                    NoeErrorCode.ValidationFailed,
                                    $"Journal generation mismatch for '{ownership.ThreadId.Value}': expected {pinned.Value}, got {gen.Value}.")));
                    }

                    var ownershipCheck = await ValidateOwnershipForPutAsync(
                        ownership,
                        isHistoricalRecovery: false,
                        boundary: null,
                        ct).ConfigureAwait(false);
                    if (!ownershipCheck.IsSuccess)
                    {
                        return (
                            ReplicationMessageKind.QueryTipResponse,
                            new ReplicationHeader(corr, Error: ownershipCheck.Error));
                    }

                    var validatedOwnership = ownershipCheck.Value.AckOwnership;
                    var certified = await ReadCertifiedTipAsync(validatedOwnership, gen, ct).ConfigureAwait(false);
                    if (!certified.IsSuccess)
                        return (ReplicationMessageKind.QueryTipResponse, new ReplicationHeader(corr, Error: certified.Error));
                    var reference = certified.Value;
                    return (
                        ReplicationMessageKind.QueryTipResponse,
                        new ReplicationHeader(
                            corr,
                            Ownership: validatedOwnership,
                            Generation: gen,
                            HasTip: reference is not null,
                            TipSeq: reference?.Seq ?? 0,
                            TipByteEnd: reference?.ByteEnd ?? 0,
                            TipSha256: reference?.Sha256));
                }
                finally
                {
                    threadGate.Release();
                }
            }

            case ReplicationMessageKind.PutChunkRequest:
            {
                if (message.Header.Ownership is not { } ownership ||
                    message.Header.Generation is not { } gen ||
                    message.Header.Digest is not { } digest)
                {
                    if (message.Header.Ownership is { } malformed)
                        _history.DiscardIdlePrefix(malformed.ThreadId);
                    return (
                        ReplicationMessageKind.PutChunkResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Malformed PutChunkRequest header.")));
                }

                var frame = new JournalChunkFrame(ownership, gen, message.Header.Offset, message.Payload, digest);
                var requested = message.Header.HistoricalBoundary;
                var result = await PutChunkCoreAsync(frame, requested is not null, requested, ct, stagingAttempt).ConfigureAwait(false);
                var response = !result.IsSuccess
                    ? new ReplicationHeader(corr, Error: result.Error)
                    : result.Value is { } ack
                        ? new ReplicationHeader(corr, Ack: ack)
                        : new ReplicationHeader(corr, StagedByteEnd: frame.Offset + frame.Bytes.Length);
                return (ReplicationMessageKind.PutChunkResponse, response);
            }

            case ReplicationMessageKind.CheckAttachmentsRequest:
            {
                var requested = message.Header.Digests ?? [];
                var missing = new List<Sha256Digest>();
                foreach (var digest in requested)
                {
                    if (!await HasValidAttachmentAsync(digest, ct).ConfigureAwait(false))
                        missing.Add(digest);
                }

                return (
                    ReplicationMessageKind.CheckAttachmentsResponse,
                    new ReplicationHeader(corr, Digests: missing));
            }

            case ReplicationMessageKind.PutAttachmentRequest:
            {
                if (message.Header.Attachment is not { } manifest)
                {
                    return (
                        ReplicationMessageKind.PutAttachmentResponse,
                        new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, "Missing attachment manifest.")));
                }

                using Stream stream = MemoryMarshal.TryGetArray(message.Payload, out var segment) && segment.Array is not null
                    ? new MemoryStream(segment.Array, segment.Offset, segment.Count, writable: false)
                    : new ReadOnlyMemoryStream(message.Payload);
                var result = await PutAttachmentAsync(manifest, stream, ct).ConfigureAwait(false);
                return result.IsSuccess
                    ? (ReplicationMessageKind.PutAttachmentResponse, new ReplicationHeader(corr, Attachment: result.Value))
                    : (ReplicationMessageKind.PutAttachmentResponse, new ReplicationHeader(corr, Error: result.Error));
            }

            default:
                return (
                    ReplicationMessageKind.PutChunkResponse,
                    new ReplicationHeader(corr, Error: new NoeError(NoeErrorCode.ValidationFailed, $"Unsupported message kind '{message.Kind}'.")));
        }
    }

    private ValueTask<NoeResult<DecodedReplicationMessage>> SendRpcAsync(
        IPeerTransport transport,
        AuthorityTerm authorityTerm,
        ReplicationMessageKind kind,
        ReplicationHeader header,
        ReadOnlyMemory<byte> payload,
        CancellationToken ct)
    {
        var encoded = JournalReplicationCodec.Encode(kind, header, payload.Span);
        return SendEncodedRpcAsync(transport, authorityTerm, kind, header.CorrelationId, encoded, ct);
    }

    private async ValueTask<NoeResult<DecodedReplicationMessage>> SendEncodedRpcAsync(
        IPeerTransport transport,
        AuthorityTerm authorityTerm,
        ReplicationMessageKind kind,
        RequestId correlationId,
        ReadOnlyMemory<byte> encodedPayload,
        CancellationToken ct)
    {
        var tcs = new TaskCompletionSource<DecodedReplicationMessage>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pendingRpcs[correlationId] = tcs;

        try
        {
            var envelope = new PeerEnvelope(
                Sender: transport.Remote,
                AuthorityTerm: authorityTerm,
                ConnectionGeneration: Math.Max(1, transport.ConnectionGeneration),
                Stream: PeerStream.Journals,
                Seq: 1,
                Ack: 0,
                DedupeKey: correlationId,
                Payload: encodedPayload);

            using var timeoutCts = new CancellationTokenSource(_options.RequestTimeout, _timeProvider);
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

            await transport.SendAsync(envelope, linkedCts.Token).ConfigureAwait(false);

            var response = await tcs.Task.WaitAsync(linkedCts.Token).ConfigureAwait(false);
            return NoeResult<DecodedReplicationMessage>.Success(response);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return NoeResult<DecodedReplicationMessage>.Failure(
                NoeErrorCode.AuthorityUnavailable,
                $"Replication RPC '{kind}' timed out after {_options.RequestTimeout}.");
        }
        catch (IOException ex)
        {
            return NoeResult<DecodedReplicationMessage>.Failure(
                NoeErrorCode.AuthorityUnavailable,
                ex.Message);
        }
        finally
        {
            _pendingRpcs.TryRemove(correlationId, out _);
        }
    }
}
