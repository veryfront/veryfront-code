export interface paths {
    "/account/analytics/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get run analytics
         * @description Returns run analytics.
         */
        get: operations["getAccountRunAnalytics"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/accounts/{account_id}/input-requests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List account input requests
         * @description Lists the input requests across an account's projects that the caller can see, with the caller's own read and archived marks.
         */
        get: operations["listAccountInputRequests"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/conversations/{conversation_id}/child-runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List conversation child runs
         * @description Lists child runs in a conversation.
         */
        get: operations["listConversationChildRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/conversations/{conversation_id}/input-requests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List conversation input requests
         * @description Lists input requests in a conversation.
         */
        get: operations["listConversationInputRequests"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/conversations/{conversation_id}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List conversation runs
         * @description Lists runs in a conversation.
         */
        get: operations["listConversationRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/events/{event_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get a canonical event
         * @description Returns one Agent Events Protocol CloudEvent by exact source and event id. Run sources use durable row ids. Model-call UUID ids read usage evidence; durable row ids read captured input for authorized human run editors.
         */
        get: operations["getCanonicalEvent"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/input-requests/{input_request_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get input request
         * @description Returns an input request.
         */
        get: operations["getInputRequest"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        /**
         * Update input request marks
         * @description Marks an input request read or archived for the caller only.
         */
        patch: operations["updateInputRequest"];
        trace?: never;
    };
    "/input-requests/{input_request_id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Cancel input request
         * @description Cancels an input request.
         */
        post: operations["cancelInputRequest"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/input-requests/{input_request_id}/responses": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Respond to input request
         * @description Submits a response to an input request.
         */
        post: operations["createInputResponse"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/projects/{project_reference}/evals/{eval_id}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List evaluation runs
         * @description Lists runs of an evaluation.
         */
        get: operations["listEvalRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/projects/{project_reference}/input-requests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List project input requests
         * @description Lists the input requests in a project that the caller can see.
         */
        get: operations["listProjectInputRequests"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/projects/{project_reference}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List project runs
         * @description Lists runs in a project.
         */
        get: operations["listProjectRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/projects/{project_reference}/webhooks/{webhook_definition_id}/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List webhook runs
         * @description Lists runs of a webhook.
         */
        get: operations["listProjectWebhookRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List runs
         * @description Lists runs.
         */
        get: operations["listRuns"];
        put?: never;
        /**
         * Create run
         * @description Creates a run of type agent, workflow or task.
         */
        post: operations["createRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get run
         * @description Returns a run.
         */
        get: operations["getRun"];
        put?: never;
        post?: never;
        /**
         * Delete run
         * @description Deletes a run.
         */
        delete: operations["deleteRun"];
        options?: never;
        head?: never;
        /**
         * Update run
         * @description Updates a run’s title and labels.
         */
        patch: operations["updateRun"];
        trace?: never;
    };
    "/runs/{run_id}/cancel": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Cancel run
         * @description Requests cancellation of a run and its descendants.
         */
        post: operations["cancelRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/child-runs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List child runs
         * @description Lists child runs of a run.
         */
        get: operations["listRunChildRuns"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/embedding-contexts": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Append native embedding contexts.
         * @description Append native embedding contexts.
         */
        post: operations["appendEmbeddingContexts"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/embedding-contexts/{event_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Read one authoritative embedding context occurrence.
         * @description Read one authoritative embedding context occurrence.
         */
        get: operations["getEmbeddingContext"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/embedding-contexts/exact": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Append native embedding contexts with exact storage identifiers.
         * @description Append native embedding contexts with exact storage identifiers.
         */
        post: operations["appendExactEmbeddingContexts"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/event-tokens": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Create run event token
         * @description Issue a nondelegating event-writer credential for a direct child run.
         */
        post: operations["createRunEventToken"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/events": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List run events
         * @description Lists run events for one run. Use sort_order for direction, event_class for fact or delta events, and include_descendants to include readable child runs. With event_representation=run-events-v1, page cursors are opaque.
         */
        get: operations["listRunEvents"];
        put?: never;
        /**
         * Append run events
         * @description Appends run events.
         */
        post: operations["appendRunEvents"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/events/{event_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get run event
         * @description Returns a run event.
         */
        get: operations["getRunEvent"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/events/exact": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List exact run events
         * @description Read persisted CloudEvents with exact positive PostgreSQL IDs and opaque scope-bound store-qualified cursors. The current run and every producing descendant are authorized for each request. Reuse the position with the same sort order, filters and descendant selection; event-type order and duplication do not change selection. This live read is not a snapshot and IDs allocated before commit can appear later.
         */
        get: operations["listExactRunEvents"];
        put?: never;
        /**
         * Append run events with exact IDs
         * @description Append events using canonical decimal-string PostgreSQL storage IDs. Run-local and external sequence counters stay numeric. The existing numeric append operation remains available. Authorization, generation fencing, idempotency and replay are enforced by the same owning writers.
         */
        post: operations["appendExactRunEvents"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/events/exact/{event_id}": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get exact run event
         * @description Read one persisted CloudEvent using its exact positive PostgreSQL decimal physical ID. Protocol UUID identities and synthetic rows are outside this operation. A conflicting captured owner is not readable through a current projection, and ambiguous physical identities fail closed.
         */
        get: operations["getExactRunEvent"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/events/summary": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get run event summary
         * @description Summarizes run events.
         */
        get: operations["getRunEventsSummary"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/fail": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Fail a run
         * @description End a running run as failed with its error (or use finalize_run); returns the run.
         */
        post: operations["failRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/finalize": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Finalize a run
         * @description End a run as completed with output or failed with an error, by status; returns the run.
         */
        post: operations["finalizeRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/heartbeats": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Send run heartbeat
         * @description Renews the run’s execution lease.
         */
        post: operations["createRunHeartbeat"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/input-requests": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List run input requests
         * @description Lists input requests for a run.
         */
        get: operations["listRunInputRequests"];
        put?: never;
        /**
         * Create input request
         * @description Creates an input request for a run.
         */
        post: operations["createRunInputRequest"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/model-call-inputs": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List model-call input references
         * @description Lists exact input event references for run editors. Read each input through GET /events/{event_id} with its source. Captured messages and tools are excluded from this page. Service-account reads are unsupported.
         */
        get: operations["listRunModelCallInputs"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/model-call-usage": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List model-call usage references
         * @description Lists exact usage event references for usage readers. Read each usage event through GET /events/{event_id} with its source. Reported tokens and costs are excluded from this page. Service-account reads are unsupported.
         */
        get: operations["listRunModelCallUsage"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/pause": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Pause run
         * @description Requests a pause for a run.
         */
        post: operations["pauseRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/resume": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Resume run
         * @description Resumes a waiting run.
         */
        post: operations["resumeRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/snapshot": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Get run snapshot
         * @description Returns a run snapshot.
         */
        get: operations["getRunSnapshot"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/stream": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * Stream run events
         * @description Streams run events. With event_representation=run-events-v1, frames carry target CloudEvents and opaque resume positions.
         */
        get: operations["streamRunEvents"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/{run_id}/succeed": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        get?: never;
        put?: never;
        /**
         * Succeed a run
         * @description End a running run as succeeded with its final output (or use finalize_run); returns the run.
         */
        post: operations["succeedRun"];
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
    "/runs/event-types": {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        /**
         * List run event types
         * @description Lists run event types and their payload schemas.
         */
        get: operations["listRunEventTypes"];
        put?: never;
        post?: never;
        delete?: never;
        options?: never;
        head?: never;
        patch?: never;
        trace?: never;
    };
}
export type webhooks = Record<string, never>;
export interface components {
    schemas: {
        /** @description An incremental activity update with runtime-defined additional fields. */
        ActivityDeltaPayload: {
            /**
             * @description Identifies this payload as ACTIVITY_DELTA.
             * @enum {string}
             */
            type: "ACTIVITY_DELTA";
        };
        /** @description An activity snapshot with runtime-defined additional fields. */
        ActivitySnapshotPayload: {
            /**
             * @description Identifies this payload as ACTIVITY_SNAPSHOT.
             * @enum {string}
             */
            type: "ACTIVITY_SNAPSHOT";
        };
        /** @description Immediate authenticated initiator, recorded by the server; execution credentials identify their issuing service account, not the original caller. */
        Actor: {
            /** @description ID of the submitting principal within its `type`. */
            id: string;
            /**
             * @description Kind of authenticated principal that submitted the response.
             * @enum {string}
             */
            type: "user" | "api_key" | "service_account" | "system";
        };
        /** @description Agent admission for an agent target with `conversation_id`. The conversation's latest message must be a persisted user message. Before durable queue admission, the prepared active user message and its run/conversation/input identity wrapper must fit 2 MiB of serialized UTF-8 JSON. Larger prepared requests fail with INVALID_INPUT before quota charging or dispatch and are never truncated. See https://veryfront.com/docs/cloud/connect-agent-runtime. */
        AgentAdmissionConfig: {
            /** @description Worker display identity only; grants no execution capabilities. */
            agent_identity?: {
                /** @description Display name of the worker for this run. */
                name: string;
            };
            /** @description Deprecated. Send an `Idempotency-Key` header instead. */
            client_run_id?: string;
            /**
             * Format: uuid
             * @description User who composed the triggering message.
             */
            composing_user_id?: string;
            /** @description Required for `worker`: the `implementation_kind` the agent worker registered with. */
            implementation_kind?: string;
            /**
             * Format: uuid
             * @description Persisted user message that starts the run; defaults to the latest conversation message.
             */
            input_message_id?: string;
            /**
             * @description Who executes the agent: `worker` hands the run to a registered agent worker that claims it, `project` runs the deployed project agent, `hosted` runs the Veryfront chat agent.
             * @enum {string}
             */
            mode: "hosted" | "project" | "worker";
            /**
             * Format: uuid
             * @description Preview branch UUID when `source_target_kind` is `preview_branch`.
             */
            source_target_branch_id?: string;
            /**
             * Format: uuid
             * @description Environment UUID when `source_target_kind` is `environment`.
             */
            source_target_environment_id?: string;
            /**
             * @description Worker source selection: project, main_branch, environment, or preview_branch.
             * @enum {string}
             */
            source_target_kind?: "project" | "main_branch" | "environment" | "preview_branch";
            /** @description Pin the run to one registered worker by its `worker_key`; omit to let any matching worker claim it. */
            worker_key?: string;
        };
        AgentRunAuthorizationSealedPayload: {
            /** @enum {string} */
            type: "AGENT_RUN_AUTHORIZATION_SEALED";
        };
        AgentRunAuthorizationSealedPayloadRedacted: {
            /** @enum {string} */
            type: "AGENT_RUN_AUTHORIZATION_SEALED";
        };
        AgentRunBillingUsageRetainedPayload: {
            /** @enum {string} */
            type: "AGENT_RUN_BILLING_USAGE_RETAINED";
        };
        AgentRunBillingUsageRetainedPayloadRedacted: {
            /** @enum {string} */
            type: "AGENT_RUN_BILLING_USAGE_RETAINED";
        };
        /** @description Hosted chat context was compacted into a summary and retained tail. */
        AgentRunContextCompactedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_CONTEXT_COMPACTED.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTEXT_COMPACTED";
        } & {
            /**
             * Format: double
             * @description Elapsed time from the producer’s run anchor in milliseconds, when reported.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Checkpoint emission time in milliseconds since the Unix epoch, when recorded.
             */
            emittedAt?: number;
            /** @description Identifier of the first context entry retained after the summary. */
            firstKeptEntryId: string;
            /** @description The source run’s exact active user input ID, or an empty array. Replay validates the source run binding. */
            preservedMessageIds?: string[];
            /**
             * @description Limit that triggered compaction: the model context window or the transport request body.
             * @enum {string}
             */
            reason: "context_window" | "transport_body";
            /**
             * Format: int64
             * @description Tokens reserved from the total budget. The compacted context must fit within tokenBudget minus reserveTokens.
             */
            reserveTokens: number;
            /** @description Summary of the context removed by compaction. */
            summary: {
                /** @description Summary text that replaces the compacted context entries. */
                text: string;
            };
            /**
             * Format: int64
             * @description Total token budget used by the compaction operation.
             */
            tokenBudget: number;
            /**
             * Format: int64
             * @description Estimated context token count after compaction, including the summary.
             */
            tokensAfter: number;
            /**
             * Format: int64
             * @description Estimated context token count before compaction.
             */
            tokensBefore: number;
            /**
             * @description Identifies this payload as AGENT_RUN_CONTEXT_COMPACTED.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTEXT_COMPACTED";
        };
        /** @description Hosted chat context was compacted into a summary and retained tail. Only the event type is visible. */
        AgentRunContextCompactedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_CONTEXT_COMPACTED.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTEXT_COMPACTED";
        };
        /** @description Receipt for a control-plane dispatch request. Producers can append only the version 1 receipt. */
        AgentRunControlPlaneDispatchAcceptedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
        } & {
            /** @description Base64url-encoded SHA-256 digest of the dispatch request, used to detect duplicate requests. */
            requestHash: string;
            /**
             * @description Identifies a control-plane dispatch receipt.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
        };
        /** @description Dispatch history entry containing a version 1 receipt or a server-recorded version 2 intent. */
        AgentRunControlPlaneDispatchAcceptedPayloadRead: {
            /** @description Base64url-encoded SHA-256 digest of the dispatch request, used to detect duplicate requests. */
            requestHash: string;
            /**
             * @description Identifies a control-plane dispatch receipt.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
        } | {
            /**
             * Format: uuid
             * @description Identifier of this dispatch attempt.
             */
            dispatchAttemptId: string;
            /**
             * Format: date-time
             * @description Expiration time of the lease when the intent was recorded.
             */
            leaseExpiresAt: string;
            /** @description Identifier of the holder of the detached execution lease. */
            leaseOwner: string;
            /**
             * Format: uuid
             * @description Identifier of the project that owns the run.
             */
            projectId: string;
            /** @description Base64url-encoded SHA-256 digest of the dispatch request, used to detect duplicate requests. */
            requestHash: string;
            /**
             * Format: uuid
             * @description Previous dispatch attempt resumed by a manual continuation.
             */
            resumesDispatchAttemptId?: string;
            /** @description Identifier of the run being dispatched. */
            runId: string;
            /**
             * @description The server recorded the dispatch intent before invoking the runtime.
             * @enum {string}
             */
            state: "intent_recorded";
            /**
             * Format: int64
             * @description Number of transport recoveries for this run, starting at zero for the initial dispatch.
             */
            transportRecoveryAttempt: number;
            /**
             * @description Identifies a control-plane dispatch receipt.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
            /**
             * Format: double
             * @description Receipt format version for a detached dispatch intent.
             * @enum {number}
             */
            version: 2;
        };
        /** @description Receipt for a control-plane dispatch request. Producers can append only the version 1 receipt. Only the event type is visible. */
        AgentRunControlPlaneDispatchAcceptedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
        };
        /** @description A request to start a hosted default chat run was queued. */
        AgentRunDefaultChatStartEnqueuedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_DEFAULT_CHAT_START_ENQUEUED.
             * @enum {string}
             */
            type: "AGENT_RUN_DEFAULT_CHAT_START_ENQUEUED";
        };
        /** @description A scheduled run could not act for the person who scheduled it and continued without a delegated grant. */
        AgentRunDelegationUnavailablePayload: {
            /** @description Human-readable explanation of why the run could not act for the person who scheduled it. */
            message: string;
            /**
             * @description Reason delegation was unavailable: no standing consent covers the scheduled run.
             * @enum {string}
             */
            reason: "no_covering_consent";
            /**
             * @description Identifies this payload as AGENT_RUN_DELEGATION_UNAVAILABLE.
             * @enum {string}
             */
            type: "AGENT_RUN_DELEGATION_UNAVAILABLE";
        };
        /** @description The runtime accepted a dispatch attempt for detached execution. */
        AgentRunDetachedAcceptedPayload: {
            /**
             * Format: uuid
             * @description Identifier of the dispatch attempt accepted for execution.
             */
            dispatchAttemptId: string;
            /** @description Identifier of the holder of the detached execution lease. */
            leaseOwner: string;
            /**
             * @description Identifies this payload as AGENT_RUN_DETACHED_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_DETACHED_ACCEPTED";
        };
        /** @description The runtime accepted a dispatch attempt for detached execution. Only the event type is visible. */
        AgentRunDetachedAcceptedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_DETACHED_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_DETACHED_ACCEPTED";
        };
        /** @description The runtime was observed entering execution for this run. */
        AgentRunExecutionStartObservedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_EXECUTION_START_OBSERVED.
             * @enum {string}
             */
            type: "AGENT_RUN_EXECUTION_START_OBSERVED";
        };
        /** @description A non-interactive run attempted to call an integration tool without a connected project integration. */
        AgentRunIntegrationConnectionRefusedPayload: {
            /** @description Identifier of the integration that lacks a connected project connection. */
            integration: string;
            /** @description Human-readable explanation of the missing connection. */
            message: string;
            /** @description Name of the integration tool that was refused. */
            toolName: string;
            /**
             * @description Identifies this payload as AGENT_RUN_INTEGRATION_CONNECTION_REFUSED.
             * @enum {string}
             */
            type: "AGENT_RUN_INTEGRATION_CONNECTION_REFUSED";
        };
        AgentRunInvokeAgentBillingModeRetainedPayload: {
            /** @enum {string} */
            type: "AGENT_RUN_INVOKE_AGENT_BILLING_MODE_RETAINED";
        };
        AgentRunInvokeAgentBillingModeRetainedPayloadRedacted: {
            /** @enum {string} */
            type: "AGENT_RUN_INVOKE_AGENT_BILLING_MODE_RETAINED";
        };
        /** @description Recorded input context for a chat model call, including messages, tools and generation controls. */
        AgentRunModelCallContextRecordedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
        } & {
            /**
             * Format: double
             * @description Elapsed milliseconds from the run producer timing anchor when the event was emitted.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Producer event emission time in Unix epoch milliseconds.
             */
            emittedAt?: number;
            /** @description Ordered messages supplied to the model. */
            messages: ({
                /** @description System instruction text supplied to the model. */
                content: string;
                /** @description Prompt-cache metadata keyed by provider. */
                providerOptions?: {
                    [key: string]: {
                        /** @description Prompt-cache control for this provider. */
                        cacheControl: {
                            /**
                             * @description Requested cache lifetime, five minutes or one hour.
                             * @enum {string}
                             */
                            ttl?: "5m" | "1h";
                            /**
                             * @description Requests ephemeral prompt caching.
                             * @enum {string}
                             */
                            type: "ephemeral";
                        };
                    };
                };
                /**
                 * @description Identifies a system instruction message.
                 * @enum {string}
                 */
                role: "system";
            } | {
                /** @description Ordered text and attachment parts of the user message. */
                content: ({
                    /** @description Text supplied in this message part. */
                    text: string;
                    /**
                     * @description Identifies a text content part.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /** @description File name of the attachment, when supplied. */
                    filename?: string;
                    /** @description Media type of the attachment. */
                    mediaType: string;
                    /**
                     * @description Whether the attachment is an image or another file.
                     * @enum {string}
                     */
                    type: "image" | "file";
                    /** @description URL of the attachment supplied to the model. */
                    url: string;
                })[];
                /**
                 * @description Identifies a user message.
                 * @enum {string}
                 */
                role: "user";
            } | {
                /** @description Ordered text and tool calls from the assistant message. */
                content: ({
                    /** @description Text supplied in this message part. */
                    text: string;
                    /**
                     * @description Identifies a text content part.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /** @description Arguments supplied to the tool. */
                    input: unknown;
                    /** @description Whether the provider executed the tool itself. */
                    providerExecuted?: boolean;
                    /** @description Identifier linking the tool call to its result. */
                    toolCallId: string;
                    /** @description Name of the tool called. */
                    toolName: string;
                    /**
                     * @description Identifies an assistant tool call.
                     * @enum {string}
                     */
                    type: "tool-call";
                })[];
                /** @description Provider-generated assistant controls preserved as finite, acyclic JSON data for faithful replay. */
                providerMetadata?: {
                    [key: string]: unknown;
                };
                /**
                 * @description Identifies an assistant message.
                 * @enum {string}
                 */
                role: "assistant";
            } | {
                /** @description Ordered results of tool calls. */
                content: {
                    /** @description Output returned by the tool. */
                    output: {
                        /**
                         * @description Indicates that the result is represented as JSON.
                         * @enum {string}
                         */
                        type: "json";
                        /** @description Value returned by the tool. */
                        value: unknown;
                    };
                    /** @description Identifier linking the tool call to its result. */
                    toolCallId: string;
                    /** @description Name of the tool called. */
                    toolName: string;
                    /**
                     * @description Identifies a tool result content part.
                     * @enum {string}
                     */
                    type: "tool-result";
                }[];
                /**
                 * @description Identifies a message containing tool results.
                 * @enum {string}
                 */
                role: "tool";
            })[];
            /** @description Resolved model identity for the call. */
            model?: {
                /** @description Resolved model identifier for the call. */
                id: string;
                /** @description Provider identifier for the resolved model. */
                modelProvider?: string;
            };
            /**
             * Format: uuid
             * @description Identifier correlating this context with the model call, when recorded.
             */
            modelCallId?: string;
            /** @description Generation controls and native provider options supplied for this call. */
            request?: {
                /**
                 * Format: double
                 * @description Requested penalty based on token repetition frequency.
                 */
                frequencyPenalty?: number;
                /**
                 * Format: double
                 * @description Requested maximum number of output tokens.
                 */
                maxOutputTokens?: number;
                /** @description Whether parallel tool calls were requested to be enabled. */
                parallelToolCalls?: boolean;
                /**
                 * Format: double
                 * @description Requested penalty for tokens already present in the generated text.
                 */
                presencePenalty?: number;
                /** @description Full native provider options as data-only JSON objects keyed by provider or alias. Maximum depth 64, 65536 JSON nodes, 8388608 UTF-8 JSON bytes and 16384 UTF-8 bytes per key. */
                providerOptions?: {
                    [key: string]: {
                        [key: string]: unknown;
                    };
                };
                /** @description Requested reasoning controls. */
                reasoning?: {
                    /**
                     * Format: int64
                     * @description Requested token budget for reasoning.
                     */
                    budgetTokens?: number;
                    /**
                     * @description Requested level of reasoning effort.
                     * @enum {string}
                     */
                    effort?: "low" | "medium" | "high" | "max";
                    /** @description Whether reasoning was requested to be enabled. */
                    enabled?: boolean;
                };
                /** @description Requested output format for the model response. */
                responseFormat?: {
                    /**
                     * @description Requests a text response.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /**
                     * @description Requests a JSON response.
                     * @enum {string}
                     */
                    type: "json";
                } | {
                    /** @description Description of the expected structured response. */
                    description?: string;
                    /** @description Name of the requested response schema. */
                    name: string;
                    /** @description Schema specifying the expected JSON response shape. */
                    schema: unknown;
                    /** @description Whether strict schema adherence was requested. */
                    strict?: boolean;
                    /**
                     * @description Requests JSON matching a supplied schema.
                     * @enum {string}
                     */
                    type: "json_schema";
                };
                /**
                 * Format: double
                 * @description Requested random seed for generation.
                 */
                seed?: number;
                /** @description Sequences at which generation should stop. */
                stopSequences?: string[];
                /**
                 * Format: double
                 * @description Requested sampling temperature.
                 */
                temperature?: number;
                /** @description Tool selection constraint. The value none forbids tool calls, and an object forces a named tool. */
                toolChoice?: "none" | {
                    /** @description Name of the tool the model must call. */
                    toolName: string;
                    /**
                     * @description Forces a call to a named tool.
                     * @enum {string}
                     */
                    type: "tool";
                };
                /**
                 * Format: double
                 * @description Requested number of highest-probability tokens to sample from.
                 */
                topK?: number;
                /**
                 * Format: double
                 * @description Requested nucleus-sampling cumulative probability cutoff.
                 */
                topP?: number;
            };
            /** @description Tool definitions made available to the model for this call. */
            tools?: ({
                /** @description Tool instructions supplied to the model. */
                description?: string;
                /** @description Schema describing arguments accepted by the tool. */
                inputSchema: unknown;
                /** @description Name exposed to the model for this tool. */
                name: string;
                /**
                 * @description Identifies a function tool.
                 * @enum {string}
                 */
                type: "function";
            } | {
                /** @description Configuration arguments supplied for the provider-native tool. */
                args: {
                    [key: string]: unknown;
                };
                /** @description Provider-native tool identifier containing a dot. */
                id: string;
                /** @description Name exposed to the model for this tool. */
                name: string;
                /**
                 * @description Identifies a provider-native tool.
                 * @enum {string}
                 */
                type: "provider";
            })[];
            /**
             * @description Identifies a recorded model call context event.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
        };
        /** @description Recorded chat model call context returned in diagnostics that may access the captured input. */
        AgentRunModelCallContextRecordedPayloadRead: {
            /**
             * Format: double
             * @description Elapsed milliseconds from the run producer timing anchor when the event was emitted.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Producer event emission time in Unix epoch milliseconds.
             */
            emittedAt?: number;
            /** @description Ordered messages supplied to the model. */
            messages: ({
                /** @description System instruction text supplied to the model. */
                content: string;
                /** @description Prompt-cache metadata keyed by provider. */
                providerOptions?: {
                    [key: string]: {
                        /** @description Prompt-cache control for this provider. */
                        cacheControl: {
                            /**
                             * @description Requested cache lifetime, five minutes or one hour.
                             * @enum {string}
                             */
                            ttl?: "5m" | "1h";
                            /**
                             * @description Requests ephemeral prompt caching.
                             * @enum {string}
                             */
                            type: "ephemeral";
                        };
                    };
                };
                /**
                 * @description Identifies a system instruction message.
                 * @enum {string}
                 */
                role: "system";
            } | {
                /** @description Ordered text and attachment parts of the user message. */
                content: ({
                    /** @description Text supplied in this message part. */
                    text: string;
                    /**
                     * @description Identifies a text content part.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /** @description File name of the attachment, when supplied. */
                    filename?: string;
                    /** @description Media type of the attachment. */
                    mediaType: string;
                    /**
                     * @description Whether the attachment is an image or another file.
                     * @enum {string}
                     */
                    type: "image" | "file";
                    /** @description URL of the attachment supplied to the model. */
                    url: string;
                })[];
                /**
                 * @description Identifies a user message.
                 * @enum {string}
                 */
                role: "user";
            } | {
                /** @description Ordered text and tool calls from the assistant message. */
                content: ({
                    /** @description Text supplied in this message part. */
                    text: string;
                    /**
                     * @description Identifies a text content part.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /** @description Arguments supplied to the tool. */
                    input: unknown;
                    /** @description Whether the provider executed the tool itself. */
                    providerExecuted?: boolean;
                    /** @description Identifier linking the tool call to its result. */
                    toolCallId: string;
                    /** @description Name of the tool called. */
                    toolName: string;
                    /**
                     * @description Identifies an assistant tool call.
                     * @enum {string}
                     */
                    type: "tool-call";
                })[];
                /** @description Provider-generated assistant controls preserved as finite, acyclic JSON data for faithful replay. */
                providerMetadata?: {
                    [key: string]: unknown;
                };
                /**
                 * @description Identifies an assistant message.
                 * @enum {string}
                 */
                role: "assistant";
            } | {
                /** @description Ordered results of tool calls. */
                content: {
                    /** @description Output returned by the tool. */
                    output: {
                        /**
                         * @description Indicates that the result is represented as JSON.
                         * @enum {string}
                         */
                        type: "json";
                        /** @description Value returned by the tool. */
                        value: unknown;
                    };
                    /** @description Identifier linking the tool call to its result. */
                    toolCallId: string;
                    /** @description Name of the tool called. */
                    toolName: string;
                    /**
                     * @description Identifies a tool result content part.
                     * @enum {string}
                     */
                    type: "tool-result";
                }[];
                /**
                 * @description Identifies a message containing tool results.
                 * @enum {string}
                 */
                role: "tool";
            })[];
            /** @description Resolved model identity for the call. */
            model?: {
                /** @description Resolved model identifier for the call. */
                id: string;
                /** @description Provider identifier for the resolved model. */
                modelProvider?: string;
            };
            /**
             * Format: uuid
             * @description Identifier correlating this context with the model call, when recorded.
             */
            modelCallId?: string;
            /** @description Generation controls and native provider options supplied for this call. */
            request?: {
                /**
                 * Format: double
                 * @description Requested penalty based on token repetition frequency.
                 */
                frequencyPenalty?: number;
                /**
                 * Format: double
                 * @description Requested maximum number of output tokens.
                 */
                maxOutputTokens?: number;
                /** @description Whether parallel tool calls were requested to be enabled. */
                parallelToolCalls?: boolean;
                /**
                 * Format: double
                 * @description Requested penalty for tokens already present in the generated text.
                 */
                presencePenalty?: number;
                /** @description Full native provider options as data-only JSON objects keyed by provider or alias. Maximum depth 64, 65536 JSON nodes, 8388608 UTF-8 JSON bytes and 16384 UTF-8 bytes per key. */
                providerOptions?: {
                    [key: string]: {
                        [key: string]: unknown;
                    };
                };
                /** @description Requested reasoning controls. */
                reasoning?: {
                    /**
                     * Format: int64
                     * @description Requested token budget for reasoning.
                     */
                    budgetTokens?: number;
                    /**
                     * @description Requested level of reasoning effort.
                     * @enum {string}
                     */
                    effort?: "low" | "medium" | "high" | "max";
                    /** @description Whether reasoning was requested to be enabled. */
                    enabled?: boolean;
                };
                /** @description Requested output format for the model response. */
                responseFormat?: {
                    /**
                     * @description Requests a text response.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /**
                     * @description Requests a JSON response.
                     * @enum {string}
                     */
                    type: "json";
                } | {
                    /** @description Description of the expected structured response. */
                    description?: string;
                    /** @description Name of the requested response schema. */
                    name: string;
                    /** @description Schema specifying the expected JSON response shape. */
                    schema: unknown;
                    /** @description Whether strict schema adherence was requested. */
                    strict?: boolean;
                    /**
                     * @description Requests JSON matching a supplied schema.
                     * @enum {string}
                     */
                    type: "json_schema";
                };
                /**
                 * Format: double
                 * @description Requested random seed for generation.
                 */
                seed?: number;
                /** @description Sequences at which generation should stop. */
                stopSequences?: string[];
                /**
                 * Format: double
                 * @description Requested sampling temperature.
                 */
                temperature?: number;
                /** @description Tool selection constraint. The value none forbids tool calls, and an object forces a named tool. */
                toolChoice?: "none" | {
                    /** @description Name of the tool the model must call. */
                    toolName: string;
                    /**
                     * @description Forces a call to a named tool.
                     * @enum {string}
                     */
                    type: "tool";
                };
                /**
                 * Format: double
                 * @description Requested number of highest-probability tokens to sample from.
                 */
                topK?: number;
                /**
                 * Format: double
                 * @description Requested nucleus-sampling cumulative probability cutoff.
                 */
                topP?: number;
            };
            /** @description Tool definitions made available to the model for this call. */
            tools?: ({
                /** @description Tool instructions supplied to the model. */
                description?: string;
                /** @description Schema describing arguments accepted by the tool. */
                inputSchema: unknown;
                /** @description Name exposed to the model for this tool. */
                name: string;
                /**
                 * @description Identifies a function tool.
                 * @enum {string}
                 */
                type: "function";
            } | {
                /** @description Configuration arguments supplied for the provider-native tool. */
                args: {
                    [key: string]: unknown;
                };
                /** @description Provider-native tool identifier containing a dot. */
                id: string;
                /** @description Name exposed to the model for this tool. */
                name: string;
                /**
                 * @description Identifies a provider-native tool.
                 * @enum {string}
                 */
                type: "provider";
            })[];
            /**
             * @description Identifies a recorded model call context event.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
        } | {
            /**
             * Format: double
             * @description Elapsed milliseconds from the run producer timing anchor when the event was emitted.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Producer event emission time in Unix epoch milliseconds.
             */
            emittedAt?: number;
            /** @description Ordered messages supplied to the model. */
            messages: ({
                /** @description System instruction text supplied to the model. */
                content: string;
                /** @description Prompt-cache metadata keyed by provider. */
                providerOptions?: {
                    [key: string]: {
                        /** @description Prompt-cache control for this provider. */
                        cacheControl: {
                            /**
                             * @description Requested cache lifetime, five minutes or one hour.
                             * @enum {string}
                             */
                            ttl?: "5m" | "1h";
                            /**
                             * @description Requests ephemeral prompt caching.
                             * @enum {string}
                             */
                            type: "ephemeral";
                        };
                    };
                };
                /**
                 * @description Identifies a system instruction message.
                 * @enum {string}
                 */
                role: "system";
            } | {
                /** @description Ordered text and attachment parts of the user message. */
                content: ({
                    /** @description Text supplied in this message part. */
                    text: string;
                    /**
                     * @description Identifies a text content part.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /** @description File name of the attachment, when supplied. */
                    filename?: string;
                    /** @description Media type of the attachment. */
                    mediaType: string;
                    /**
                     * @description Whether the attachment is an image or another file.
                     * @enum {string}
                     */
                    type: "image" | "file";
                    /** @description URL of the attachment supplied to the model. */
                    url: string;
                })[];
                /**
                 * @description Identifies a user message.
                 * @enum {string}
                 */
                role: "user";
            } | {
                /** @description Ordered text and tool calls from the assistant message. */
                content: ({
                    /** @description Text supplied in this message part. */
                    text: string;
                    /**
                     * @description Identifies a text content part.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /** @description Arguments supplied to the tool. */
                    input: unknown;
                    /** @description Whether the provider executed the tool itself. */
                    providerExecuted?: boolean;
                    /** @description Identifier linking the tool call to its result. */
                    toolCallId: string;
                    /** @description Name of the tool called. */
                    toolName: string;
                    /**
                     * @description Identifies an assistant tool call.
                     * @enum {string}
                     */
                    type: "tool-call";
                })[];
                /** @description Provider-generated assistant controls preserved as finite, acyclic JSON data for faithful replay. */
                providerMetadata?: {
                    [key: string]: unknown;
                };
                /**
                 * @description Identifies an assistant message.
                 * @enum {string}
                 */
                role: "assistant";
            } | {
                /** @description Ordered results of tool calls. */
                content: {
                    /** @description Output returned by the tool. */
                    output: {
                        /**
                         * @description Indicates that the result is represented as JSON.
                         * @enum {string}
                         */
                        type: "json";
                        /** @description Value returned by the tool. */
                        value: unknown;
                    };
                    /** @description Identifier linking the tool call to its result. */
                    toolCallId: string;
                    /** @description Name of the tool called. */
                    toolName: string;
                    /**
                     * @description Identifies a tool result content part.
                     * @enum {string}
                     */
                    type: "tool-result";
                }[];
                /**
                 * @description Identifies a message containing tool results.
                 * @enum {string}
                 */
                role: "tool";
            })[];
            /** @description Resolved model identity for the call. */
            model?: {
                /** @description Resolved model identifier for the call. */
                id: string;
                /** @description Provider identifier for the resolved model. */
                modelProvider?: string;
            };
            /**
             * Format: uuid
             * @description Identifier correlating this context with the project model call.
             */
            modelCallId: string;
            /** @description Generation controls and native provider options supplied for this call. */
            request?: {
                /**
                 * Format: double
                 * @description Requested penalty based on token repetition frequency.
                 */
                frequencyPenalty?: number;
                /**
                 * Format: double
                 * @description Requested maximum number of output tokens.
                 */
                maxOutputTokens?: number;
                /** @description Whether parallel tool calls were requested to be enabled. */
                parallelToolCalls?: boolean;
                /**
                 * Format: double
                 * @description Requested penalty for tokens already present in the generated text.
                 */
                presencePenalty?: number;
                /** @description Full native provider options as data-only JSON objects keyed by provider or alias. Maximum depth 64, 65536 JSON nodes, 8388608 UTF-8 JSON bytes and 16384 UTF-8 bytes per key. */
                providerOptions?: {
                    [key: string]: {
                        [key: string]: unknown;
                    };
                };
                /** @description Requested reasoning controls. */
                reasoning?: {
                    /**
                     * Format: int64
                     * @description Requested token budget for reasoning.
                     */
                    budgetTokens?: number;
                    /**
                     * @description Requested level of reasoning effort.
                     * @enum {string}
                     */
                    effort?: "low" | "medium" | "high" | "max";
                    /** @description Whether reasoning was requested to be enabled. */
                    enabled?: boolean;
                };
                /** @description Requested output format for the model response. */
                responseFormat?: {
                    /**
                     * @description Requests a text response.
                     * @enum {string}
                     */
                    type: "text";
                } | {
                    /**
                     * @description Requests a JSON response.
                     * @enum {string}
                     */
                    type: "json";
                } | {
                    /** @description Description of the expected structured response. */
                    description?: string;
                    /** @description Name of the requested response schema. */
                    name: string;
                    /** @description Schema specifying the expected JSON response shape. */
                    schema: unknown;
                    /** @description Whether strict schema adherence was requested. */
                    strict?: boolean;
                    /**
                     * @description Requests JSON matching a supplied schema.
                     * @enum {string}
                     */
                    type: "json_schema";
                };
                /**
                 * Format: double
                 * @description Requested random seed for generation.
                 */
                seed?: number;
                /** @description Sequences at which generation should stop. */
                stopSequences?: string[];
                /**
                 * Format: double
                 * @description Requested sampling temperature.
                 */
                temperature?: number;
                /** @description Tool selection constraint. The value none forbids tool calls, and an object forces a named tool. */
                toolChoice?: "none" | {
                    /** @description Name of the tool the model must call. */
                    toolName: string;
                    /**
                     * @description Forces a call to a named tool.
                     * @enum {string}
                     */
                    type: "tool";
                };
                /**
                 * Format: double
                 * @description Requested number of highest-probability tokens to sample from.
                 */
                topK?: number;
                /**
                 * Format: double
                 * @description Requested nucleus-sampling cumulative probability cutoff.
                 */
                topP?: number;
            };
            /** @description Tool definitions made available to the model for this call. */
            tools?: ({
                /** @description Tool instructions supplied to the model. */
                description?: string;
                /** @description Schema describing arguments accepted by the tool. */
                inputSchema: unknown;
                /** @description Name exposed to the model for this tool. */
                name: string;
                /**
                 * @description Identifies a function tool.
                 * @enum {string}
                 */
                type: "function";
            } | {
                /** @description Configuration arguments supplied for the provider-native tool. */
                args: {
                    [key: string]: unknown;
                };
                /** @description Provider-native tool identifier containing a dot. */
                id: string;
                /** @description Name exposed to the model for this tool. */
                name: string;
                /**
                 * @description Identifies a provider-native tool.
                 * @enum {string}
                 */
                type: "provider";
            })[];
            /**
             * @description Identifies a recorded model call context event.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
        };
        /** @description Type-only model call context returned when the captured input is withheld. */
        AgentRunModelCallContextRecordedPayloadRedacted: {
            /**
             * @description Identifies the redacted model call context event.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
        };
        /** @description Records one attempt to send a model call to a provider. */
        AgentRunModelCallProviderAttemptRecordedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_MODEL_CALL_PROVIDER_ATTEMPT_RECORDED.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_PROVIDER_ATTEMPT_RECORDED";
        };
        /** @description Records one attempt to send a model call to a provider. Only the event type is visible. */
        AgentRunModelCallProviderAttemptRecordedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_MODEL_CALL_PROVIDER_ATTEMPT_RECORDED.
             * @enum {string}
             */
            type: "AGENT_RUN_MODEL_CALL_PROVIDER_ATTEMPT_RECORDED";
        };
        /** @description Captures the native provider blocks needed to replay an assistant turn. */
        AgentRunProviderReplayCheckpointedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED";
        } & {
            /**
             * Format: double
             * @description Elapsed time in milliseconds reported by the producer at the checkpoint.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Time the checkpoint was emitted, in milliseconds since the Unix epoch.
             */
            emittedAt?: number;
            /** @description Identifier of the assistant message this checkpoint belongs to. */
            messageId: string;
            /**
             * @description Provider whose native blocks the checkpoint preserves.
             * @enum {string}
             */
            provider: "anthropic" | "openai-responses";
            /** @description Zero-based part index of each provider block in the turn, in strictly increasing order. */
            providerBlockPositions: number[];
            /** @description Native content blocks in their original order within the assistant turn. */
            providerBlocks: {
                /** @description Opaque provider data to replay unchanged, not message text for display. */
                block: {
                    [key: string]: unknown;
                };
                /**
                 * @description Provider that produced the block. Must match the checkpoint provider.
                 * @enum {string}
                 */
                provider: "anthropic" | "openai-responses";
                /**
                 * @description Marks a part that preserves a provider’s native content block.
                 * @enum {string}
                 */
                type: "provider-block";
            }[];
            /** @description Number of blocks in each original provider message, in order. The counts sum to the number of provider blocks. */
            providerMessageBlockCounts?: number[];
            /**
             * Format: int64
             * @description Total number of parts in the turn, including parts that are not provider blocks.
             */
            totalPartCount: number;
            /**
             * @description Identifies a provider replay checkpoint.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED";
            /**
             * Format: double
             * @description Version of the replay checkpoint format.
             * @enum {number}
             */
            version: 1;
        };
        /** @description Summarizes a replay checkpoint without exposing the provider blocks or their positions. */
        AgentRunProviderReplayCheckpointedPayloadRead: {
            /**
             * Format: double
             * @description Elapsed time in milliseconds reported by the producer at the checkpoint.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Time the checkpoint was emitted, in milliseconds since the Unix epoch.
             */
            emittedAt?: number;
            /** @description Identifier of the assistant message this checkpoint belongs to. */
            messageId: string;
            /**
             * @description Provider whose native blocks the checkpoint preserves.
             * @enum {string}
             */
            provider: "anthropic" | "openai-responses";
            /**
             * Format: int64
             * @description Number of native provider blocks stored in the checkpoint.
             */
            providerBlockCount: number;
            /** @description Number of blocks in each original provider message, in order. The counts sum to the number of provider blocks. */
            providerMessageBlockCounts?: number[];
            /**
             * Format: int64
             * @description Total number of parts in the turn, including parts that are not provider blocks.
             */
            totalPartCount: number;
            /**
             * @description Identifies a provider replay checkpoint.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED";
            /**
             * Format: double
             * @description Version of the replay checkpoint format.
             * @enum {number}
             */
            version: 1;
        };
        /** @description Captures the native provider blocks needed to replay an assistant turn. Only the event type is visible. */
        AgentRunProviderReplayCheckpointedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED";
        };
        /** @description Marks the end of an assistant turn for provider replay. */
        AgentRunProviderReplayTurnFinishedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED";
        };
        /** @description Marks the end of an assistant turn for provider replay. Only the event type is visible. */
        AgentRunProviderReplayTurnFinishedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED";
        };
        /** @description Marks the start of an assistant turn for provider replay. */
        AgentRunProviderReplayTurnStartedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_PROVIDER_REPLAY_TURN_STARTED.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_TURN_STARTED";
        };
        /** @description Marks the start of an assistant turn for provider replay. Only the event type is visible. */
        AgentRunProviderReplayTurnStartedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_PROVIDER_REPLAY_TURN_STARTED.
             * @enum {string}
             */
            type: "AGENT_RUN_PROVIDER_REPLAY_TURN_STARTED";
        };
        /** @description The upload identifiers in the message list handed to the runtime were sealed at dispatch. */
        AgentRunReplayedUploadsSealedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_REPLAYED_UPLOADS_SEALED.
             * @enum {string}
             */
            type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED";
        };
        /** @description The upload identifiers in the message list handed to the runtime were sealed at dispatch. Only the event type is visible. */
        AgentRunReplayedUploadsSealedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_REPLAYED_UPLOADS_SEALED.
             * @enum {string}
             */
            type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED";
        };
        /** @description The run request was accepted and queued for execution. */
        AgentRunRequestEnqueuedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_REQUEST_ENQUEUED.
             * @enum {string}
             */
            type: "AGENT_RUN_REQUEST_ENQUEUED";
        };
        /** @description Server-owned request acceptance or queue admission provenance was recorded. */
        AgentRunRequestProvenanceRecordedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_REQUEST_PROVENANCE_RECORDED.
             * @enum {string}
             */
            type: "AGENT_RUN_REQUEST_PROVENANCE_RECORDED";
        };
        /** @description Server-owned request acceptance or queue admission provenance was recorded. Only the event type is visible. */
        AgentRunRequestProvenanceRecordedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_REQUEST_PROVENANCE_RECORDED.
             * @enum {string}
             */
            type: "AGENT_RUN_REQUEST_PROVENANCE_RECORDED";
        };
        /** @description The run was requeued for another attempt to invoke the runtime. */
        AgentRunRuntimeInvokeRetriedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_RUNTIME_INVOKE_RETRIED.
             * @enum {string}
             */
            type: "AGENT_RUN_RUNTIME_INVOKE_RETRIED";
        };
        /** @description The runtime owner for this run was assigned or cleared. */
        AgentRunRuntimeOwnerBoundPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_RUNTIME_OWNER_BOUND.
             * @enum {string}
             */
            type: "AGENT_RUN_RUNTIME_OWNER_BOUND";
        };
        /** @description The runtime accepted the immutable child task input receipt. */
        AgentRunTaskInputAcceptedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_TASK_INPUT_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TASK_INPUT_ACCEPTED";
        };
        /** @description The runtime accepted the immutable child task input receipt. Only the event type is visible. */
        AgentRunTaskInputAcceptedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_TASK_INPUT_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TASK_INPUT_ACCEPTED";
        };
        /** @description Canonical child task input was sealed at admission. */
        AgentRunTaskInputAdmittedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_TASK_INPUT_ADMITTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TASK_INPUT_ADMITTED";
        };
        /** @description Canonical child task input was sealed at admission. Only the event type is visible. */
        AgentRunTaskInputAdmittedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_TASK_INPUT_ADMITTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TASK_INPUT_ADMITTED";
        };
        /** @description A trusted runtime admitted an exact tool-call start occurrence before remote dispatch. */
        AgentRunToolCallAdmittedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_TOOL_CALL_ADMITTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TOOL_CALL_ADMITTED";
        };
        /** @description Runtime tool exposure state was checkpointed for a later invocation of the same run. */
        AgentRunToolExposureCheckpointedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED";
        } & {
            /** @description Fingerprint of the authorized tool catalog at the checkpoint, when supplied. */
            authorizedCatalogFingerprint?: string;
            /**
             * Format: double
             * @description Elapsed time from the producer’s run anchor in milliseconds, when reported.
             */
            elapsedMs?: number;
            /**
             * Format: int64
             * @description Checkpoint emission time in milliseconds since the Unix epoch, when recorded.
             */
            emittedAt?: number;
            /** @description Names of the tools loaded into the runtime at the checkpoint. */
            loadedToolNames: string[];
            /**
             * @description Identifies this payload as AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED";
            /** @description Checkpoint format version: 1 stores sorted unique tool names, while 2 preserves their order. */
            version: 1 | 2;
        };
        /** @description Runtime tool exposure state was checkpointed for a later invocation of the same run. Only the event type is visible. */
        AgentRunToolExposureCheckpointedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED";
        };
        /** @description A child run result could not be delivered to the waiting tool call. */
        AgentRunToolResultDeliveryFailedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_TOOL_RESULT_DELIVERY_FAILED.
             * @enum {string}
             */
            type: "AGENT_RUN_TOOL_RESULT_DELIVERY_FAILED";
        };
        /** @description A tool result was submitted to resume a waiting run. */
        AgentRunToolResultSubmittedPayload: {
            /**
             * @description Identifies this payload as AGENT_RUN_TOOL_RESULT_SUBMITTED.
             * @enum {string}
             */
            type: "AGENT_RUN_TOOL_RESULT_SUBMITTED";
        };
        /** @description A registered worker accepted an action for this run. */
        AgentRunWorkerExecutionAcceptedPayload: {
            /**
             * Format: date-time
             * @description Time the worker accepted the action.
             */
            acceptedAt: string;
            /**
             * Format: uuid
             * @description Identifier of the worker execution that accepted the action.
             */
            executionId: string;
            /** @description Runtime instance responsible for this execution. */
            runtimeInstance: {
                /**
                 * Format: uuid
                 * @description Identifier of the registered runtime instance.
                 */
                id: string;
                /**
                 * @description Identifies the runtime as a worker.
                 * @enum {string}
                 */
                mode: "worker";
                /** @description Display name of the runtime instance, when available. */
                name?: string;
            };
            /**
             * @description Identifies this payload as AGENT_RUN_WORKER_EXECUTION_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_WORKER_EXECUTION_ACCEPTED";
        };
        /** @description A registered worker accepted an action for this run. Only the event type is visible. */
        AgentRunWorkerExecutionAcceptedPayloadRedacted: {
            /**
             * @description Identifies this payload as AGENT_RUN_WORKER_EXECUTION_ACCEPTED.
             * @enum {string}
             */
            type: "AGENT_RUN_WORKER_EXECUTION_ACCEPTED";
        };
        /** @description A public stable AG-UI 1.0 event emitted by the Runs stream when event_representation=ag-ui. */
        AgUiRunEvent: {
            [key: string]: unknown;
        };
        AgUiRunStreamFrame: {
            event: components["schemas"]["AgUiRunEvent"];
            position: string | null;
        };
        /** @description An ordered batch of run events with an exact decimal string event cursor. */
        AppendExactRunEventsRequest: {
            /** @description One to 100 event payloads in append order. Each payload identifies its event type. */
            events: (components["schemas"]["TextMessageStartPayload"] | components["schemas"]["TextMessageContentPayload"] | components["schemas"]["TextMessageEndPayload"] | components["schemas"]["ToolCallStartPayload"] | components["schemas"]["ToolCallArgsPayload"] | components["schemas"]["ToolCallChunkPayload"] | components["schemas"]["ToolCallEndPayload"] | components["schemas"]["ToolCallResultPayload"] | components["schemas"]["MessagesSnapshotPayload"] | components["schemas"]["StateSnapshotPayload"] | components["schemas"]["StateDeltaPayload"] | components["schemas"]["StepStartedPayload"] | components["schemas"]["StepFinishedPayload"] | components["schemas"]["ReasoningStartPayload"] | components["schemas"]["ReasoningMessageStartPayload"] | components["schemas"]["ReasoningMessageContentPayload"] | components["schemas"]["ReasoningMessageEndPayload"] | components["schemas"]["ReasoningContentPayload"] | components["schemas"]["ReasoningEndPayload"] | components["schemas"]["ActivitySnapshotPayload"] | components["schemas"]["ActivityDeltaPayload"] | components["schemas"]["ToolCallStatusChangedPayload"] | components["schemas"]["InputRequestCreatedPayload"] | components["schemas"]["InputRequestUpdatedPayload"] | components["schemas"]["ChildRunStatusChangedPayload"] | components["schemas"]["RunLogCapturedPayload"] | components["schemas"]["UrlCitedPayload"] | components["schemas"]["DocumentCitedPayload"] | components["schemas"]["FileAttachedPayload"] | components["schemas"]["FilesChangedPayload"] | components["schemas"]["RuntimeEventRecordedPayload"] | components["schemas"]["AgentRunContextCompactedPayload"] | components["schemas"]["AgentRunControlPlaneDispatchAcceptedPayload"] | components["schemas"]["AgentRunToolExposureCheckpointedPayload"] | components["schemas"]["AgentRunProviderReplayCheckpointedPayload"] | components["schemas"]["AgentRunModelCallContextRecordedPayload"])[];
            /** @description Last stored event ID the writer has seen, as a decimal string. Use "0" for an empty history. Required for batches containing Model Call Context events. */
            expected_previous_event_id?: string | null;
            /** @description Last agent event sequence number the writer has seen. Omit for project runs. */
            expected_previous_external_event_sequence?: number | null;
            /**
             * @description Defaults to agent for agent runs. Omit for project runs. This operation rejects publish_only, which is reserved for conversation-scoped writes.
             * @enum {string}
             */
            external_sequence_scope?: "agent" | "publish_only";
            /** @description Managed agent recovery snapshot and pending message IDs. The snapshot_event_index identifies the snapshot event in this batch. */
            recovery_checkpoint?: {
                pending_model_turn_message_ids: string[];
                snapshot: {
                    [key: string]: unknown;
                };
                /** Format: int64 */
                snapshot_event_index: number;
            };
            /** @description Execution and step observations linked to events by zero-based event_index. */
            runtime_observations?: {
                observations: ({
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "execution_entry";
                    /** Format: uuid */
                    occurrence_id: string;
                } | {
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "step_started";
                    /** Format: uuid */
                    step_id: string;
                } | {
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "step_ended";
                    /** Format: uuid */
                    step_id: string;
                } | {
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "step_message";
                    /** Format: uuid */
                    message_span_id: string;
                    /** Format: uuid */
                    step_id: string;
                })[];
                /**
                 * Format: double
                 * @enum {number}
                 */
                version: 1;
            };
            /** @description Tool call occurrences to admit. Each event_index points to the corresponding start event in the zero-based events array. */
            tool_call_starts?: {
                /** Format: int64 */
                event_index: number;
                /** Format: uuid */
                occurrence_id: string;
            }[];
        };
        /** @description Result of a run event append with exact decimal string event IDs and numeric sequence numbers. */
        AppendExactRunEventsResponse: {
            /** @description Exact decimal string IDs of accepted events in request order, including events matched on replay. */
            acknowledged_event_ids?: string[];
            /**
             * Format: int64
             * @description Number of events newly stored. A fully replayed batch can return zero.
             */
            appended_count: number;
            /** @description Exact event cursor after the append. Pass this decimal string unchanged as expected_previous_event_id for the next batch. */
            latest_event_id: string;
            /**
             * Format: int64
             * @description Latest position in the agent event sequence after the append.
             */
            latest_external_event_sequence?: number;
            /** @description Receipts linking captured model calls to their stored context events. */
            model_call_captures?: {
                event_id: string;
                /** Format: uuid */
                model_call_id: string;
                /** Format: uuid */
                project_id: string;
                /** Format: uuid */
                run_id: string;
            }[];
            /** @description Decimal string IDs of the snapshot and checkpoint events and the numeric external sequence of the snapshot. */
            recovery_checkpoint?: {
                checkpoint_event_id: string;
                snapshot_event_id: string;
                /** Format: int64 */
                snapshot_external_sequence: number;
            };
            /**
             * Format: uuid
             * @description ID of the run that received the events.
             */
            run_id: string;
            /** @description Receipts linking each admitted tool call occurrence to its start and admission events. */
            tool_call_admissions?: {
                admission_event_id: string;
                /** Format: uuid */
                occurrence_id: string;
                /** Format: uuid */
                project_id: string;
                public_tool_call_id: string;
                /** Format: uuid */
                run_id: string;
                start_event_id: string;
                tool_call_id: string;
            }[];
        };
        /** @description An ordered batch of run events with an optional numeric event cursor. */
        AppendRunEventsRequest: {
            /** @description One to 100 event payloads in append order. Each payload identifies its event type. */
            events: (components["schemas"]["TextMessageStartPayload"] | components["schemas"]["TextMessageContentPayload"] | components["schemas"]["TextMessageEndPayload"] | components["schemas"]["ToolCallStartPayload"] | components["schemas"]["ToolCallArgsPayload"] | components["schemas"]["ToolCallChunkPayload"] | components["schemas"]["ToolCallEndPayload"] | components["schemas"]["ToolCallResultPayload"] | components["schemas"]["MessagesSnapshotPayload"] | components["schemas"]["StateSnapshotPayload"] | components["schemas"]["StateDeltaPayload"] | components["schemas"]["StepStartedPayload"] | components["schemas"]["StepFinishedPayload"] | components["schemas"]["ReasoningStartPayload"] | components["schemas"]["ReasoningMessageStartPayload"] | components["schemas"]["ReasoningMessageContentPayload"] | components["schemas"]["ReasoningMessageEndPayload"] | components["schemas"]["ReasoningContentPayload"] | components["schemas"]["ReasoningEndPayload"] | components["schemas"]["ActivitySnapshotPayload"] | components["schemas"]["ActivityDeltaPayload"] | components["schemas"]["ToolCallStatusChangedPayload"] | components["schemas"]["InputRequestCreatedPayload"] | components["schemas"]["InputRequestUpdatedPayload"] | components["schemas"]["ChildRunStatusChangedPayload"] | components["schemas"]["RunLogCapturedPayload"] | components["schemas"]["UrlCitedPayload"] | components["schemas"]["DocumentCitedPayload"] | components["schemas"]["FileAttachedPayload"] | components["schemas"]["FilesChangedPayload"] | components["schemas"]["RuntimeEventRecordedPayload"] | components["schemas"]["AgentRunContextCompactedPayload"] | components["schemas"]["AgentRunControlPlaneDispatchAcceptedPayload"] | components["schemas"]["AgentRunToolExposureCheckpointedPayload"] | components["schemas"]["AgentRunProviderReplayCheckpointedPayload"] | components["schemas"]["AgentRunModelCallContextRecordedPayload"])[];
            /** @description Last stored event ID the writer has seen. Use 0 for an empty history. Required for batches containing Model Call Context events. */
            expected_previous_event_id?: number | null;
            /** @description Last agent event sequence number the writer has seen. Omit for project runs. */
            expected_previous_external_event_sequence?: number | null;
            /**
             * @description Defaults to agent for agent runs. Omit for project runs. This operation rejects publish_only, which is reserved for conversation-scoped writes.
             * @enum {string}
             */
            external_sequence_scope?: "agent" | "publish_only";
            /** @description Managed agent recovery snapshot and pending message IDs. The snapshot_event_index identifies the snapshot event in this batch. */
            recovery_checkpoint?: {
                pending_model_turn_message_ids: string[];
                snapshot: {
                    [key: string]: unknown;
                };
                /** Format: int64 */
                snapshot_event_index: number;
            };
            /** @description Execution and step observations linked to events by zero-based event_index. */
            runtime_observations?: {
                observations: ({
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "execution_entry";
                    /** Format: uuid */
                    occurrence_id: string;
                } | {
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "step_started";
                    /** Format: uuid */
                    step_id: string;
                } | {
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "step_ended";
                    /** Format: uuid */
                    step_id: string;
                } | {
                    /** Format: int64 */
                    event_index: number;
                    /** @enum {string} */
                    kind: "step_message";
                    /** Format: uuid */
                    message_span_id: string;
                    /** Format: uuid */
                    step_id: string;
                })[];
                /**
                 * Format: double
                 * @enum {number}
                 */
                version: 1;
            };
            /** @description Tool call occurrences to admit. Each event_index points to the corresponding start event in the zero-based events array. */
            tool_call_starts?: {
                /** Format: int64 */
                event_index: number;
                /** Format: uuid */
                occurrence_id: string;
            }[];
        };
        /** @description Result of a run event append with numeric event IDs. */
        AppendRunEventsResponse: {
            /** @description Numeric IDs of accepted events in request order, including events matched on replay. */
            acknowledged_event_ids?: number[];
            /**
             * Format: int64
             * @description Number of events newly stored. A fully replayed batch can return zero.
             */
            appended_count: number;
            /**
             * Format: int64
             * @description Numeric event cursor after the append. Use it as expected_previous_event_id for the next batch.
             */
            latest_event_id: number;
            /**
             * Format: int64
             * @description Latest position in the agent event sequence after the append.
             */
            latest_external_event_sequence?: number;
            /** @description Receipts linking captured model calls to their stored context events. */
            model_call_captures?: {
                event_id: string;
                /** Format: uuid */
                model_call_id: string;
                /** Format: uuid */
                project_id: string;
                /** Format: uuid */
                run_id: string;
            }[];
            /** @description Numeric IDs of the snapshot and checkpoint events and the external sequence number of the snapshot. */
            recovery_checkpoint?: {
                /** Format: int64 */
                checkpoint_event_id: number;
                /** Format: int64 */
                snapshot_event_id: number;
                /** Format: int64 */
                snapshot_external_sequence: number;
            };
            /**
             * Format: uuid
             * @description ID of the run that received the events.
             */
            run_id: string;
            /** @description Receipts linking each admitted tool call occurrence to its start and admission events. */
            tool_call_admissions?: {
                admission_event_id: string;
                /** Format: uuid */
                occurrence_id: string;
                /** Format: uuid */
                project_id: string;
                public_tool_call_id: string;
                /** Format: uuid */
                run_id: string;
                start_event_id: string;
                tool_call_id: string;
            }[];
        };
        /** @description A child run started by invoke_agent changed state. */
        ChildRunStatusChangedPayload: {
            /** @description Identifier of the invoked agent, or null if unavailable. */
            childAgentId?: string | null;
            /** @description Identifier of the child conversation, or null if unavailable. */
            childConversationId?: string | null;
            /** @description Identifier of the message for the child run, or null if unavailable. */
            childMessageId?: string | null;
            /** @description Identifier of the child run. */
            childRunId: string;
            /** @description Summary of the task delegated to the child agent. */
            description?: string;
            /** @description New lifecycle state of the child run. */
            status: string;
            /** @description Identifier of the parent tool call that invoked the child agent. */
            toolCallId: string;
            /**
             * @description Identifies this payload as CHILD_RUN_STATUS_CHANGED.
             * @enum {string}
             */
            type: "CHILD_RUN_STATUS_CHANGED";
        };
        /** @description Estimated EUR usage value before tax: total values billed credits at EUR 0.10 each; provider converts recorded USD cost at the catalog reference rate; platform is total minus provider and can be negative. These amounts are visible to authorized run readers and do not represent invoice charges or actual purchase prices. Descendants sum the same per-run amounts. Credits are exact billed units. Signed decimal strings have at most eight fractional digits. Unknown provider costs leave provider and platform null. Status is independent of token capture; unavailable requires all amounts null. Posted amounts come from the billing ledger and may change through later adjustments. */
        Cost: {
            /** @description Billed credit units. */
            credits: string | null;
            /**
             * @description Currency of reference usage value and provider costs.
             * @enum {string}
             */
            currency: "EUR";
            /** @description Reference usage value minus estimated provider cost; null when either amount is unknown. */
            platform: string | null;
            /** @description Recorded provider USD cost converted to EUR at the catalog reference rate; null when unknown. */
            provider: string | null;
            /**
             * @description Whether charges are estimated, posted or unavailable.
             * @enum {string}
             */
            status: "estimated" | "posted" | "unavailable";
            /** @description Billed credits valued at EUR 0.10 per credit, independent of subscription or purchase discounts. */
            total: string | null;
        };
        /** @description A newly created run with resolved target and recorded trigger. */
        CreatedRun: {
            /** @description Files produced by the run. */
            artifacts?: components["schemas"]["RunArtifact"][];
            /**
             * Format: uuid
             * @description Batch containing the run.
             */
            batch_id?: string;
            /** @description Definition-specific execution configuration. */
            config?: {
                [key: string]: unknown;
            };
            /**
             * @description Present and true when the credential may read this run as metadata and usage only: input and output are null, and title, labels, config, logs, failure details, artifacts, schemas, metadata and conversation references are omitted. Absent on a complete run.
             * @enum {boolean}
             */
            content_redacted?: true;
            /** @description Pending control requests and the current wait. */
            control?: {
                cancellation?: components["schemas"]["RunCancellation"];
                pause?: components["schemas"]["RunPause"];
                waiting?: components["schemas"]["RunWait"];
            };
            /**
             * Format: uuid
             * @description Conversation containing the run.
             */
            conversation_id?: string;
            /**
             * Format: date-time
             * @description When the run was accepted.
             */
            created_at: string;
            /** @description Counts and usage across all descendant runs, excluding this run. */
            descendants?: {
                /**
                 * Format: int64
                 * @description Descendants that are pending, running or waiting.
                 */
                active: number;
                /** @description Whether any descendant has failed. */
                has_failures: boolean;
                /**
                 * Format: int64
                 * @description Total descendants at every depth.
                 */
                total: number;
                /** @description Aggregate usage of every descendant, excluding this run. */
                usage?: components["schemas"]["Usage"];
            };
            /** @description Failure details, present only when the run failed. */
            error?: components["schemas"]["RunFailure"];
            /** @description Resolved execution settings and diagnostics. */
            execution?: {
                /**
                 * Format: int64
                 * @description Current or last execution attempt, starting at 1; absent before execution.
                 */
                attempt?: number;
                /**
                 * Format: int64
                 * @description Elapsed time from first start to finish, including waits and retries; null when not finished.
                 */
                duration_ms?: number | null;
                /** @description Runtime process exit code, or null when no exit code was recorded. */
                exit_code?: number | null;
                /**
                 * Format: uuid
                 * @description Current or final execution assignment identity; absent before assignment or when unavailable.
                 */
                id?: string;
                /** @description Captured runtime text logs, when available. */
                logs?: string;
                /**
                 * Format: int64
                 * @description Maximum retries after the first attempt; only retryable failures are retried.
                 */
                retry_limit?: number;
                /** @description Resolved logical runtime selection; main_branch identifies the selected main-branch deployment, not a worker process. */
                runtime?: components["schemas"]["RunRuntime"];
                /** @description Actual process attribution; additive compatibility bridge while runtime retains logical selection. */
                runtime_instance?: {
                    /**
                     * Format: uuid
                     * @description Actual executing process identity.
                     */
                    id: string;
                    /** @enum {string} */
                    mode: "service" | "worker";
                    /** @description Process name captured for this execution. */
                    name?: string;
                };
                /** @description Recorded execution start mode, when available. */
                start_mode?: string;
                /**
                 * Format: int64
                 * @description Deadline for the whole run in seconds, measured from its first start and including retries.
                 */
                timeout_seconds?: number;
                /**
                 * Format: int64
                 * @description Recorded failed tool invocations during this run.
                 */
                tool_error_count?: number;
                /** @description Agent worker that claimed and executed the run; present only on worker-executed runs. */
                worker?: {
                    /**
                     * Format: date-time
                     * @description When the worker claimed the run.
                     */
                    claimed_at: string;
                    /**
                     * Format: uuid
                     * @description Agent worker ID.
                     */
                    id: string;
                    /** @description Agent implementation the worker runs, such as codex; omitted when the worker is gone. */
                    implementation_kind?: string;
                    /** @description Worker display name, omitted when the worker registered without one. */
                    name?: string;
                    /** @description Key the worker registered under, unique per project and kind; omitted when the worker is gone. */
                    worker_key?: string;
                };
            };
            /**
             * Format: date-time
             * @description When the run completed, failed or was cancelled.
             */
            finished_at?: string;
            /**
             * Format: uuid
             * @description Unique run UUID.
             */
            id: string;
            /** @description Business input supplied when the run was created. */
            input: unknown;
            input_message?: components["schemas"]["RunMessageReference"];
            /**
             * Format: uuid
             * @description Conversation message that supplied the input.
             */
            input_message_id?: string;
            /** @description Labels used to organize runs. */
            labels?: components["schemas"]["RunLabels"];
            /** @description Additional resource metadata. */
            metadata?: {
                [key: string]: unknown;
            };
            /** @description Final business output; null until successful finalization. */
            output: unknown;
            /** @description Conversation message containing the result and when it was stored; null when there is none. */
            output_message?: components["schemas"]["RunMessageReference"];
            /**
             * Format: uuid
             * @description Conversation message containing the result.
             */
            output_message_id?: string;
            /**
             * Format: uuid
             * @description Immediate parent run ID, present on child runs.
             */
            parent_run_id?: string;
            /**
             * Format: uuid
             * @description Project containing the run.
             */
            project_id: string;
            /**
             * Format: uuid
             * @description Top-level ancestor run ID, present on child runs.
             */
            root_run_id?: string;
            /** @description Public run ID that run events (metadata.run_id) and runtime tools name. Equals id for runs the server names; older runs keep their run_ ID. */
            run_id: string;
            /**
             * Format: date-time
             * @description When the runtime finished, or when the executor received its terminal event if unstamped. Subtract from finished_at to measure completion delay. Omitted when unknown.
             */
            runtime_completed_at?: string;
            /** @description Pinned schemas for business input and output; null means no declared schema. */
            schemas?: {
                input: {
                    /** @description JSON Schema captured for this run; object schemas and boolean schemas are supported. */
                    schema: boolean | {
                        [key: string]: unknown;
                    };
                    /** @description SHA-256 digest of the pinned schema. */
                    sha256: string;
                } | null;
                output: {
                    /** @description JSON Schema captured for this run; object schemas and boolean schemas are supported. */
                    schema: boolean | {
                        [key: string]: unknown;
                    };
                    /** @description SHA-256 digest of the pinned schema. */
                    sha256: string;
                } | null;
            };
            /**
             * Format: date-time
             * @description When the first execution attempt started, omitted before execution.
             */
            started_at?: string;
            /**
             * @description Current execution state.
             * @enum {string}
             */
            status: "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled";
            /** @description Resolved execution definition. */
            target: components["schemas"]["CreatedRunTarget"];
            /** @description Orchestration task ID, distinct from the execution definition. */
            task_id?: string;
            /** @description Display title, omitted when unset. */
            title?: string;
            /** @description How execution was initiated. */
            trigger: components["schemas"]["RunTrigger"];
            /**
             * Format: date-time
             * @description When the run record itself last changed. Usage changes do not advance it; read usage from the usage fields of the run.
             */
            updated_at: string;
            /** @description Usage when available; unknown measurements are null. */
            usage?: components["schemas"]["Usage"];
        };
        /** @description Resolved execution definition with its captured display identity when available. */
        CreatedRunTarget: {
            /**
             * @description Server-recorded project agent identity; absence retains legacy identity semantics.
             * @enum {string}
             */
            agent_kind?: "project";
            /** @description Definition ID without a kind prefix, such as health-check rather than task:health-check. */
            id: string;
            /** @description Display name captured at admission when available. */
            name?: string;
            /**
             * @description Kind of execution definition.
             * @enum {string}
             */
            type: "agent" | "task" | "workflow" | "tool";
        };
        /** @description Input for opening a request for a response on a run. */
        CreateInputRequestRequest: {
            /**
             * @description `tool_result` hands the answer to the waiting tool call. `none` leaves the runtime to read the request.
             * @default tool_result
             * @enum {string}
             */
            delivery: "tool_result" | "none";
            /** @description Additional instructions for the responder. */
            description?: string;
            /**
             * Format: date-time
             * @description Deadline for the request to be answered, at most seven days ahead.
             */
            expires_at?: string;
            /** @description Fields the responder can fill in. */
            fields: components["schemas"]["InputRequestField"][];
            /**
             * @description How the request is presented. `form` collects `fields`.
             * @default form
             * @enum {string}
             */
            kind: "form";
            /** @description Additional resource metadata to store with the request. */
            metadata?: {
                [key: string]: unknown;
            };
            /**
             * @description Required responder role. Defaults to human.
             * @default human
             * @enum {string}
             */
            requested_responder_type: "human" | "agent" | "system";
            /** @description Who may answer. Requires a human responder; the server resolves the run starters. */
            responder_rules?: components["schemas"]["CreateInputRequestResponderRules"];
            /** @description Question or decision shown to the responder. */
            title: string;
            /** @description The tool call the request is about, shown to the responder. Give `title` and `argument_titles` from the tool definition. */
            tool_call?: components["schemas"]["CreateInputRequestToolCall"];
            /** @description Tool invocation to request input for. Defaults to the run’s current waiting invocation. */
            tool_call_id?: string;
        };
        /** @description Input for opening a request for a response on a run. */
        CreateInputRequestRequestInput: {
            /**
             * @description `tool_result` hands the answer to the waiting tool call. `none` leaves the runtime to read the request.
             * @enum {string}
             */
            delivery?: "tool_result" | "none";
            /** @description Additional instructions for the responder. */
            description?: string;
            /**
             * Format: date-time
             * @description Deadline for the request to be answered, at most seven days ahead.
             */
            expires_at?: string;
            /** @description Fields the responder can fill in. */
            fields: components["schemas"]["InputRequestFieldInput"][];
            /**
             * @description How the request is presented. `form` collects `fields`.
             * @enum {string}
             */
            kind?: "form";
            /** @description Additional resource metadata to store with the request. */
            metadata?: {
                [key: string]: unknown;
            };
            /**
             * @description Required responder role. Defaults to human.
             * @enum {string}
             */
            requested_responder_type?: "human" | "agent" | "system";
            /** @description Who may answer. Requires a human responder; the server resolves the run starters. */
            responder_rules?: components["schemas"]["CreateInputRequestResponderRules"];
            /** @description Question or decision shown to the responder. */
            title: string;
            /** @description The tool call the request is about, shown to the responder. Give `title` and `argument_titles` from the tool definition. */
            tool_call?: components["schemas"]["CreateInputRequestToolCall"];
            /** @description Tool invocation to request input for. Defaults to the run’s current waiting invocation. */
            tool_call_id?: string;
        };
        /** @description Rules the creator sets for who may answer a request requiring a human responder. */
        CreateInputRequestResponderRules: {
            /** @description Who approves, as the gated tool's code names them: a person (`user`), everyone holding an account role (`role`), or an approver list (`list`). Only these people decide the request; the account's Owners and Admins and the project's readers may read it but not decide it. A named person who is not a member of the run's account is left out and recorded in `metadata.dropped_approvers`, and everyone who started the run is left out. If nobody is left, the request is not opened (403 `approval-no-eligible-approvers`), nor if more than 50 are (422 `approval-too-many-approvers`). A `list` entry answers 422 `approval-groups-unsupported` until approver lists are available. */
            approvers?: components["schemas"]["InputRequestApprover"][];
            /** @description Who else is asked when nobody decided the request in time (approvals escalation). Needs `approvers`. The request stays open with its deadline unchanged; escalating only adds approvers, once. */
            escalation?: components["schemas"]["InputRequestEscalation"];
            /** @description Nobody who started the run may answer. The run starters may withdraw the request instead. */
            exclude_run_starters?: boolean;
            /**
             * Format: int64
             * @description How many different approvers must approve before the call runs; default 1. A single denial settles the request at once (deny wins). Needs `approvers`; fewer people who may approve than this refuses the request when it opens (403 `approval-no-eligible-approvers`).
             */
            quorum?: number;
            /**
             * @description Project capability the responder must hold.
             * @enum {string}
             */
            required_capability?: "project.approvals.decide";
            /**
             * Format: int64
             * @description The responder must have signed in within this many seconds.
             */
            step_up_seconds?: number;
        };
        CreateInputRequestToolCall: {
            /** @description Each argument's title from the tool's input schema, keyed by argument name. */
            argument_titles?: {
                [key: string]: string;
            };
            /** @description Who reads the value of a sensitive argument on the request, keyed by argument name; each must be an argument of the call. `deciders`: people who may decide the request, or who decided it. `requester`: those people, and the person who started the run. `summary_only`: nobody; only the title and description you write can mention it. The run's own runtime always reads the full call. An argument left out is read by everyone who reads the request. */
            argument_visibility?: {
                [key: string]: "deciders" | "requester" | "summary_only";
            };
            /** @description Arguments of that exact call. */
            arguments: {
                [key: string]: unknown;
            };
            /** @description Tool the agent wants to run. */
            name: string;
            /** @description The tool's title from its definition. */
            title?: string;
        };
        /** @description Renew the execution lease for a run. Send an empty object to use the default duration. */
        CreateRunHeartbeatRequest: {
            /**
             * Format: int64
             * @description Duration of the renewed execution lease in seconds.
             * @default 60
             */
            lease_duration_seconds: number;
        };
        /** @description Renew the execution lease for a run. Send an empty object to use the default duration. */
        CreateRunHeartbeatRequestInput: {
            /**
             * Format: int64
             * @description Duration of the renewed execution lease in seconds.
             */
            lease_duration_seconds?: number;
        };
        /** @description Create a direct run with project_id, target:{type,id}, and optional input, or execute a saved schedule or webhook. Input is business data; configuration and execution settings are separate. */
        CreateRunRequest: components["schemas"]["DirectRunRequest"] | components["schemas"]["ScheduleRunRequest"] | components["schemas"]["WebhookRunRequest"];
        /** @description The full created run when readable by the caller; otherwise only its admission receipt. Replay uses the same caller visibility. */
        CreateRunResult: components["schemas"]["CreatedRun"] | components["schemas"]["RunCreationReceipt"];
        /** @description Start a run by specifying the project and the agent, task, workflow or tool to execute. */
        DirectRunRequest: {
            /**
             * Format: uuid
             * @description Batch UUID associated with the accepted run.
             */
            batch_id?: string;
            /** @description Definition-specific configuration; business keys retain their spelling on every transport. Agent targets with `conversation_id` read `agent_admission` (AgentAdmissionConfig). */
            config?: {
                [key: string]: unknown;
            };
            /**
             * Format: uuid
             * @description Conversation associated with an agent admission, when applicable.
             */
            conversation_id?: string;
            /** @description Execution overrides, separate from business input and configuration. */
            execution?: components["schemas"]["RunExecutionOptions"];
            /** @description Business input passed to the definition unchanged; omitted input resolves to null. */
            input?: unknown;
            labels?: components["schemas"]["RunLabels"];
            /** @description Caller metadata for agent targets. agentRunInternal and schema_violation are reserved. */
            metadata?: {
                [key: string]: unknown;
            };
            /** @description Started workflow node on the parent; requires parent_run_id and excludes tool_call_id. */
            node_id?: string;
            /**
             * Format: uuid
             * @description Canonical UUID of the authenticated runtime parent; ordinary users cannot assert parent authority.
             */
            parent_run_id?: string;
            /**
             * Format: uuid
             * @description UUID of the project containing the execution definition or saved source.
             */
            project_id: string;
            target: components["schemas"]["RunTarget"];
            /** @description Optional display title for the accepted run. */
            title?: string;
            /** @description Durable tool invocation on an agent parent; requires parent_run_id and excludes node_id. */
            tool_call_id?: string;
        };
        /** @description A document cited in the assistant output. */
        DocumentCitedPayload: {
            /** @description File name of the cited document. */
            filename?: string;
            /** @description MIME type of the cited document. */
            mediaType: string;
            /**
             * Format: int64
             * @description 1-based page of the cited passage.
             */
            page?: number;
            /** @description The cited passage, whole sentences, at most 2000 characters. */
            passage?: string;
            /** @description Identifier of the source cited in the assistant output. */
            sourceId: string;
            /** @description Display title of the cited document. */
            title?: string;
            /**
             * @description Identifies this payload as DOCUMENT_CITED.
             * @enum {string}
             */
            type: "DOCUMENT_CITED";
        };
        EvaluationMetricResult: {
            evidence?: {
                [key: string]: unknown;
            };
            explanation?: string;
            /** @enum {string} */
            family: "answer" | "agent" | "ops" | "judge" | "knowledge" | "check";
            name: string;
            passed?: boolean;
            /** Format: double */
            score?: number;
            /** @enum {string} */
            severity: "gate" | "soft" | "budget";
            skipped?: boolean;
        };
        EvaluationRecord: {
            checks: components["schemas"]["EvaluationMetricResult"][];
            citations?: {
                metadata?: {
                    [key: string]: unknown;
                };
                quote?: string;
                source: string;
                text?: string;
            }[];
            completed: boolean;
            /** Format: int64 */
            duration_ms: number;
            error?: components["schemas"]["RunFailure"];
            example_id: string;
            /** @description Any JSON value. The HTTP boundary rejects non-JSON values. */
            execution_input?: unknown;
            id: string;
            /** @description Any JSON value. The HTTP boundary rejects non-JSON values. */
            input: unknown;
            metadata: {
                [key: string]: unknown;
            };
            metrics: components["schemas"]["EvaluationMetricResult"][];
            /** @description Any JSON value. The HTTP boundary rejects non-JSON values. */
            output: unknown;
            /** @description Any JSON value. The HTTP boundary rejects non-JSON values. */
            reference?: unknown;
            /** Format: int64 */
            repetition: number;
            retrieved_context?: {
                content?: string;
                metadata?: {
                    [key: string]: unknown;
                };
                source: string;
                title?: string;
            }[];
            trace?: components["schemas"]["EvaluationTrace"];
            usage?: components["schemas"]["Usage"];
        };
        /** @description Public evaluation report version 1, mapped from the internal report format; internal schemaVersion is a separate version. */
        EvaluationReport: {
            /** Format: date-time */
            completed_at: string;
            dataset?: {
                /** Format: int64 */
                examples: number;
                hash: string;
                kind: string;
                path?: string;
            };
            eval_id: string;
            exports?: {
                [key: string]: unknown;
            }[];
            metadata?: {
                [key: string]: unknown;
            };
            records: components["schemas"]["EvaluationRecord"][];
            /** Format: uuid */
            run_id: string;
            /**
             * Format: double
             * @enum {number}
             */
            schema_version: 1;
            /** Format: date-time */
            started_at: string;
            summary: components["schemas"]["EvaluationSummary"];
            target: string;
        };
        /** @description Read output.report from standard run detail: either the inline report or an explicit artifact reference; serialized run.output remains at most 1 MiB. */
        EvaluationRunOutput: {
            report: components["schemas"]["EvaluationReport"];
            /** @enum {string} */
            report_storage: "inline";
        } | {
            report: components["schemas"]["RunArtifact"];
            /** @enum {string} */
            report_storage: "artifact";
            summary: components["schemas"]["EvaluationSummary"];
        };
        EvaluationSummary: {
            duration?: {
                /** Format: int64 */
                max_ms: number;
                /** Format: double */
                mean_ms: number;
                /** Format: int64 */
                min_ms: number;
                /** Format: int64 */
                p50_ms: number;
                /** Format: int64 */
                p95_ms: number;
                /** Format: int64 */
                total_ms: number;
            };
            /** Format: int64 */
            failed: number;
            failed_examples?: {
                example_id: string;
                /** Format: int64 */
                failed: number;
                flaky: boolean;
                /** Format: double */
                pass_rate: number;
                /** Format: int64 */
                passed: number;
                /** Format: int64 */
                records: number;
            }[];
            flakes?: {
                /** Format: int64 */
                examples: number;
                /** Format: int64 */
                flaky: number;
                /** Format: int64 */
                stable_failed: number;
                /** Format: int64 */
                stable_passed: number;
            };
            gate_failures?: {
                evidence?: {
                    [key: string]: unknown;
                };
                example_id: string;
                explanation?: string;
                family: string;
                name: string;
                record_id: string;
                /** Format: int64 */
                repetition: number;
                /** @enum {string} */
                severity: "gate" | "budget";
            }[];
            metrics?: {
                /** Format: int64 */
                failed: number;
                /** @enum {string} */
                family: "answer" | "agent" | "ops" | "judge" | "knowledge" | "check";
                name: string;
                /** Format: double */
                pass_rate: number;
                /** Format: int64 */
                passed: number;
                /** @enum {string} */
                severity: "gate" | "soft" | "budget";
                /** Format: int64 */
                skipped: number;
            }[];
            /** Format: double */
            pass_rate: number;
            /** Format: int64 */
            passed: number;
            /** Format: int64 */
            records: number;
            /** Format: int64 */
            skipped: number;
            usage?: components["schemas"]["Usage"];
        };
        EvaluationTrace: {
            events: unknown[];
            tool_calls: {
                error?: string;
                id?: string;
                /** @description Any JSON value. The HTTP boundary rejects non-JSON values. */
                input?: unknown;
                metadata?: {
                    [key: string]: unknown;
                };
                name: string;
                /** @description Any JSON value. The HTTP boundary rejects non-JSON values. */
                output?: unknown;
                /** @enum {string} */
                status?: "ok" | "error" | "skipped" | "denied";
            }[];
        };
        /** @description An Agent Events Protocol CloudEvent with an exact physical PostgreSQL run-event ID. The shared protocol parser validates the complete envelope and payload. */
        ExactRunEvent: ({
            /** @description Exact positive PostgreSQL int8 physical event ID, at most 9223372036854775807. */
            id: string;
        } & {
            [key: string]: unknown;
        }) & components["schemas"]["TargetRunEvent"];
        /** @description One page of stored run events with lossless event IDs. */
        ExactRunEventsResponse: {
            /** @description Matching CloudEvents in the requested order, with exact decimal event IDs. */
            data: components["schemas"]["ExactRunEvent"][];
            /** @description When has_more is true, pass next_cursor as cursor with the same run, filters and order. */
            page_info: {
                has_more: boolean;
                next_cursor: string | null;
            };
        };
        /** @description Error for a failed run. */
        FailRunRequest: {
            /** @description Failure code, message and optional details for the run. */
            error: components["schemas"]["RunFailure"];
        };
        /** @description A file emitted by the run. */
        FileAttachedPayload: {
            /** @description File name of the attachment. */
            filename?: string;
            /** @description MIME type of the attached file. */
            mediaType: string;
            /**
             * @description Identifies this payload as FILE_ATTACHED.
             * @enum {string}
             */
            type: "FILE_ATTACHED";
            /** @description Address of the attached file. */
            url?: string;
        };
        /** @description File changes proposed or applied by the runtime. */
        FilesChangedPayload: {
            /** @description File edits in the format supplied by the runtime. */
            changes: unknown;
            /** @description Runtime identifier for the change set, or null if unavailable. */
            id: string | null;
            /** @description State of the change set, or null if the runtime omitted it. */
            status: string | null;
            /**
             * @description Identifies this payload as FILES_CHANGED.
             * @enum {string}
             */
            type: "FILES_CHANGED";
        };
        /** @description Finalizes a run with output or an error. */
        FinalizeRunRequest: {
            /** @description Authoritative final text from the current run runtime, including an empty filtered answer. Not accepted for owner finalization. */
            final_text?: string;
            /** @description Any JSON value. A text-only agent runtime may omit this to use its durable final text. */
            output?: unknown;
            /**
             * @description completed: Selects successful finalization with output.
             * @enum {string}
             */
            status: "completed";
        } | {
            error: components["schemas"]["RunFailure"];
            /**
             * @description failed: Selects failed finalization with an error.
             * @enum {string}
             */
            status: "failed";
        };
        /** @description Recorded execution definition; historical IDs may be unavailable. */
        HistoricalRunTarget: {
            /**
             * @description Server-recorded project agent identity; absence retains legacy identity semantics.
             * @enum {string}
             */
            agent_kind?: "project";
            /** @description Definition ID; null when unavailable on a historical run. */
            id: string | null;
            /** @description Display name captured at admission when available. */
            name?: string;
            /**
             * @description Execution definition type.
             * @enum {string}
             */
            type: "agent" | "task" | "workflow" | "eval" | "tool";
        };
        /** @description A request for input or a decision on a run, with its current resolution state. */
        InputRequest: {
            /** @description A workflow approval whose decision's answer the run refused, so the node is asked again. On the decided request it names the request that asks again (`superseded_by`); on that request it names the decided one (`replaces`, absent when the decision came through POST /runs/{run_id}/resume). Show the message with the card. Absent on every other request. */
            answer_refused?: components["schemas"]["InputRequestAnswerRefused"];
            /** @description On a request that needs more than one approval: while open, how far it has got; once approved, who approved it (`approved` equals `required`). The approval that reaches `required` settles it as approved; a single denial settles it as denied, and then `approvals` is absent. Someone who approved it cannot answer it again. */
            approvals?: {
                /**
                 * Format: int64
                 * @description How many different approvers have approved it so far.
                 */
                approved: number;
                /** @description While it is open, only if you may decide it or are an Owner or Admin of its account: who has approved it so far, oldest first, on a single read and on lists alike. Someone who left the account since is left out. Missing for the person who started the run and for anyone else. Once an approval settles it, everyone who approved it, oldest first, the one who settled it last, for anyone who reads it. */
                approved_by?: components["schemas"]["InputRequestApprovedBy"][];
                /**
                 * Format: int64
                 * @description How many must approve before the call runs (`quorum`).
                 */
                required: number;
            };
            /** @description The shared agent's Approvers, fixed when the request opened, less whoever started the run. They decide it, while they are members of the agent's account, in addition to the account's Owners and Admins and the source project's approvers. Absent: the rules decide who answers. */
            approver_user_ids?: string[];
            /** @description On an approval whose approvers were named in code (`responder_rules.approvers_from` is `code`): who decides it, fixed when it opened. Shown to whoever may read the request, the run's starter included, so a chat can say whom it waits for. */
            approvers?: components["schemas"]["InputRequestNamedApprover"][];
            /** @description On reads by a person: whether you archived this request. */
            archived?: boolean;
            /** @description On reads of an open request: who it waits on, by role, never by name. */
            awaiting?: components["schemas"]["InputRequestAwaiting"];
            /** @description On `GET /me/inbox` only: whether you may open the request’s conversation, as `GET /conversations/{conversation_id}` would answer. False when the request has no conversation or `conversation_id` is not shown to you. */
            can_open_conversation?: boolean;
            /** @description On `GET /me/inbox` only: whether you may read the request’s run, as `GET /runs/{run_id}` would answer. False for someone who may answer the request without access to its run, such as an Approver with no role in its project. */
            can_read_run?: boolean;
            /** @description On reads: whether the caller may answer this open request, now or after signing in again. A run that ends meanwhile can still refuse the answer. */
            can_respond?: boolean;
            /**
             * @description Why the server withdrew the request: `agent_unshared` when the person no longer has the shared agent, `requester_left` when they left the account, `runtime_lost` when the agent restarted while waiting and its run failed as `RUNTIME_LOST_WHILE_WAITING`. Absent on every other request.
             * @enum {string}
             */
            cancel_reason?: "agent_unshared" | "requester_left" | "runtime_lost";
            /**
             * Format: uuid
             * @description Conversation inherited from the run.
             */
            conversation_id?: string;
            /**
             * Format: date-time
             * @description When the request was created.
             */
            created_at: string;
            /** @description The person who approved, denied or answered, as their profile reads now: the person the response records, or the owner of the personal API key it records. Present only on a submitted request a person answered; absent when the response records another principal or the person is gone. */
            decided_by?: components["schemas"]["InputRequestDecidedBy"];
            /** @description On the approval of a delegated action: what an agent asked to do as the person, and where that approval stands. Nothing changes until the person approves. */
            delegated_action?: components["schemas"]["InputRequestDelegatedAction"];
            /**
             * @description `tool_result` hands the answer to the waiting tool call. `none` leaves the runtime to read the request.
             * @enum {string}
             */
            delivery: "tool_result" | "none";
            /** @description Additional instructions for the responder. */
            description?: string;
            /**
             * @description Where the run that opened the request executes: `preview` for a preview branch or preview deployment, `release` for a release, `production` for any other deployed environment. Label a `preview` request as a test. It changes nothing about who decides: approvers are the same in every environment. Absent when unknown, such as for a main-branch or Studio editor run.
             * @enum {string}
             */
            environment?: "production" | "preview" | "release";
            /**
             * Format: date-time
             * @description When the request expires.
             */
            expires_at?: string;
            /** @description Fields the responder can fill in. */
            fields: components["schemas"]["InputRequestField"][];
            /**
             * Format: uuid
             * @description Unique input request ID.
             */
            input_request_id: string;
            /**
             * @description How the request is presented. `form` collects `fields`.
             * @enum {string}
             */
            kind: "form";
            /** @description Additional resource metadata. */
            metadata?: {
                [key: string]: unknown;
            };
            /**
             * Format: uuid
             * @description Project inherited from the run.
             */
            project_id: string;
            /** @description On reads by a person: whether you marked this request read. */
            read?: boolean;
            /** @description The agent that asks, as it was when the request was opened. Present on requests about a tool call. */
            requested_by?: components["schemas"]["InputRequestRequester"];
            /** @description Whom the run asks for, as it was when the request was opened: the person who started the run, or what started it when no person did. Absent on requests opened before this was recorded. */
            requested_for?: components["schemas"]["InputRequestRequestedFor"];
            /**
             * @description Required responder role; the authenticated actor identifies who actually responded.
             * @enum {string}
             */
            requested_responder_type: "human" | "agent" | "system";
            /**
             * Format: date-time
             * @description When the request was submitted, cancelled or expired.
             */
            resolved_at?: string;
            /** @description Who may answer. Absent: a question in a chat a person started is theirs alone to answer; any other request follows the run’s own access rules. */
            responder_rules?: components["schemas"]["InputRequestResponderRules"];
            /** @description Submitted response, or null before submission or after cancellation or expiry. */
            response: components["schemas"]["InputResponse"] | null;
            /**
             * Format: uuid
             * @description Run waiting for this input.
             */
            run_id: string;
            /** @description On reads of an admin card (`delegated_action.admin`): true when you could approve this open card but your sign-in is not recent enough (see `delegated_action.recent_sign_in_seconds`), so you must sign in again before Approve is accepted. Deny needs no new sign-in. */
            sign_in_required?: boolean;
            /**
             * @description Current resolution state.
             * @enum {string}
             */
            status: "open" | "submitted" | "cancelled" | "expired";
            /** @description Question or decision shown to the responder. */
            title: string;
            /** @description The tool call the request is about. */
            tool_call?: components["schemas"]["InputRequestToolCall"];
            /** @description Tool invocation waiting for the response. */
            tool_call_id?: string;
        };
        /** @description A workflow approval whose decision's answer the run refused, so the node is asked again. On the decided request it names the request that asks again (`superseded_by`); on that request it names the decided one (`replaces`, absent when the decision came through POST /runs/{run_id}/resume). Show the message with the card. Absent on every other request. */
        InputRequestAnswerRefused: {
            /**
             * Format: date-time
             * @description When the run refused the answer.
             */
            at: string;
            /** @description Each refused value with its path, so a form can show the message under its field. At most 20. Absent when the runtime named no field; `message` then explains the refusal. */
            errors?: components["schemas"]["InputRequestAnswerRefusedError"][];
            /** @description The runtime's validation message: which answer was wrong and the rule it broke. */
            message: string;
            /**
             * Format: uuid
             * @description On the request that asks again: the decided request whose answer the run refused.
             */
            replaces?: string;
            /**
             * Format: uuid
             * @description On the decided request: the request that asks the node again. Its decision and response stay as they were.
             */
            superseded_by?: string;
        };
        /** @description This error identifies where an answer failed validation and explains why. */
        InputRequestAnswerRefusedError: {
            /** @description The runtime's validation message for this value. */
            message: string;
            /** @description Where the refused value is in the answer: object keys and array indexes, `[]` for the answer as a whole. */
            path: (string | number)[];
        };
        /** @description This person approved a request that requires multiple approvals. */
        InputRequestApprovedBy: {
            /** @description Their name, or null when they have none. */
            name: string | null;
            /**
             * Format: uuid
             * @description Their user ID.
             */
            user_id: string;
        };
        /** @description An approval rule can name a user, an account role or an approver list. */
        InputRequestApprover: {
            /**
             * @description A person.
             * @enum {string}
             */
            type: "user";
            /**
             * Format: uuid
             * @description Their user ID.
             */
            user_id: string;
        } | {
            /**
             * @description The account role.
             * @enum {string}
             */
            role: "owner" | "admin" | "developer" | "member";
            /**
             * @description Everyone holding an account role in the run's account.
             * @enum {string}
             */
            type: "role";
        } | {
            /** @description The list name, such as `finance`. */
            name: string;
            /**
             * @description A named approver list (a group) of the account.
             * @enum {string}
             */
            type: "list";
        };
        /** @description This entry identifies the Veryfront resource a tool argument referred to when the request opened. */
        InputRequestArgumentDetail: {
            /** @description Resource avatar or icon, when it has one. */
            avatar_url?: string;
            /** @description Resource ID. */
            id: string;
            /** @description Resource name when the request was opened. */
            name: string;
            /**
             * @description Kind of Veryfront resource the argument names.
             * @enum {string}
             */
            type: "agent" | "project" | "branch" | "release" | "integration";
        };
        InputRequestAwaiting: {
            /** @description Who may decide an approval: `account_admin` the account's Owners and Admins, `project_approver` the deciding project's Owners and Admins, `agent_approver` the shared agent's Approvers, or the approvers its tool's code named (`responder_rules.approvers_from` is `code`), who then decide alone. Whoever started the run never decides it. Empty unless `responder` is `approvers`. */
            approver_roles: ("account_admin" | "project_approver" | "agent_approver")[];
            /** @description Only when you read one approval by its ID, and only if you may decide it or are an Owner or Admin of its account: the people recorded as able to decide it when it opened, sorted by name, at most 50. Missing for the person who started the run, for anyone else, and for approvals opened before Veryfront recorded who could decide them. */
            people?: components["schemas"]["InputRequestAwaitingPerson"][];
            /**
             * Format: int64
             * @description Present whenever `people` is: how many people can decide it, including any beyond the first 50.
             */
            people_total?: number;
            /**
             * @description `you`: you may answer it. `approvers`: an approval for the roles in `approver_roles`. `someone_else`: a person other than you. `agent`, `system`: no person answers it.
             * @enum {string}
             */
            responder: "you" | "approvers" | "someone_else" | "agent" | "system";
        };
        /** @description This person was eligible to decide the request when it opened. */
        InputRequestAwaitingPerson: {
            /** @description Their name, or null when they have none. */
            name: string | null;
            /**
             * Format: uuid
             * @description Their user ID.
             */
            user_id: string;
        };
        /** @description The run requested input or approval. */
        InputRequestCreatedPayload: {
            /** @description The new request for input or approval. */
            inputRequest: {
                /** @description Identifier of the input request, shared by its creation and update events. */
                id: string;
            };
            /**
             * @description Identifies this payload as INPUT_REQUEST_CREATED.
             * @enum {string}
             */
            type: "INPUT_REQUEST_CREATED";
        };
        InputRequestDecidedBy: {
            /** @description Avatar of the person, when they have one. */
            avatar_url?: string;
            /**
             * Format: uuid
             * @description ID of the person.
             */
            id: string;
            /** @description Name of the person, null when they have none. */
            name: string | null;
        };
        /** @description The action an agent asked to perform on behalf of a person and the current approval and execution state. */
        InputRequestDelegatedAction: {
            /** @description The account the action acts on, or null for none. */
            account: components["schemas"]["InputRequestDelegatedActionTarget"];
            /** @description True on an admin card (an account admin action), absent on every other: it is decided in Veryfront Studio only, never from Slack, and approved only after a sign-in within `recent_sign_in_seconds`. */
            admin?: boolean;
            /** @description People the action affects, other than the approver: at most 20, the rest counted in `affected_people_total`. An invitee without an account has their normalized (trimmed, lowercased) email as `id`. */
            affected_people: (components["schemas"]["InputRequestDelegatedActionTarget"] & {
                /**
                 * @description How the action changes their access: `gains_access`, `loses_access`, or `invited` to the account. Absent when the action affects them in no such way.
                 * @enum {string}
                 */
                change?: "gains_access" | "loses_access" | "invited";
                /** @description Their email, when the card names one. */
                email?: string;
            })[];
            /**
             * Format: int64
             * @description How many people the action affects in all, at least the length of `affected_people`; the card says "and N more" for the rest.
             */
            affected_people_total: number;
            /** @description The delegated capability the action needs, such as `agents.create`. */
            capability: string;
            /**
             * Format: uuid
             * @description On an unattended card: the standing consent the run asked under. Revoking it stops the schedule acting for the person and withdraws the card.
             */
            consent_id?: string;
            /** @description What the action costs, or null when it costs nothing. */
            cost: {
                /** @description What the action costs, in plain words. */
                summary: string;
            } | null;
            /** @description What else the card shows about the action, in order: at most 8 rows. */
            details: components["schemas"]["InputRequestDelegatedActionDetail"][];
            /** @description The project the action acts on, or null for none. */
            project: components["schemas"]["InputRequestDelegatedActionTarget"];
            /**
             * Format: int64
             * @description On an admin card: how recent, in seconds, the sign-in must be to approve it.
             */
            recent_sign_in_seconds?: number;
            /** @description Only in the REST response to the Studio call that approved, and only once: the secret the action created, such as `key` for a new API key. Show it to the person now: it is never stored or served again, a repeat of the answer omits it, and GraphQL and MCP never carry it. That response is sent with `Cache-Control: no-store`. */
            reveal?: {
                [key: string]: string;
            };
            /** @description Only in the REST response to the Studio call that approved: the action succeeded and created what holds a secret, such as an API key, but the secret could not be shown. Show the person this text. An outcome that is not known (no answer in time, a server error) or a failure carries neither this nor `reveal`. */
            reveal_unavailable?: string;
            /** @description On an unattended card: the schedule whose run asked, or null when it is no longer known. */
            schedule?: {
                /**
                 * Format: uuid
                 * @description The schedule.
                 */
                id: string;
                /** @description The schedule's name, or null when it has none. */
                name: string | null;
            } | null;
            /**
             * @description Where the approval stands. `pending` waits for the decision; `approved` and `executing` are on their way; `executed`, `failed` and `unknown` say how the one execution ended.
             * @enum {string}
             */
            status: "pending" | "approved" | "denied" | "expired" | "executing" | "executed" | "failed" | "unknown";
            /** @description What will happen, in plain words. */
            summary: string;
            /**
             * @description True on the card of a scheduled run that asked while the person was away, under the standing consent they gave it (`consent_id`); absent on every other. The card waits longer, and the run waits parked until it settles.
             * @enum {boolean}
             */
            unattended?: true;
        };
        /** @description Each row pairs a label with a value to explain the action awaiting approval. */
        InputRequestDelegatedActionDetail: {
            /** @description What the row is about, such as `Role`. */
            label: string;
            /** @description Its value, in plain words. */
            value: string;
        };
        /** @description The project the action acts on, or null for none. */
        InputRequestDelegatedActionTarget: {
            /** @description Its ID. */
            id: string;
            /** @description Its name when the approval opened. */
            name: string;
        } | null;
        /** @description Who else is asked when nobody decided the request in time (approvals escalation). Needs `approvers`. The request stays open with its deadline unchanged; escalating only adds approvers, once. */
        InputRequestEscalation: {
            /**
             * Format: int64
             * @description How long after the request opens, in seconds, nobody having decided it, the escalation approvers are asked: 60 to 604800, and before `expires_at` when the request has one.
             */
            after_seconds: number;
            /** @description Who is asked then, as `approvers` names people: they join the approvers and decide alongside them. Whoever started the run, anyone already an approver, and anyone not a member of the run's account are left out; a non-member is recorded in `metadata.dropped_escalation_approvers`. */
            approvers: components["schemas"]["InputRequestApprover"][];
        };
        /** @description Each form field defines one input the responder can provide and the type of value it accepts. */
        InputRequestField: {
            description?: string;
            label?: string;
            name: string;
            /** @default false */
            required: boolean;
            /** @enum {string} */
            type: "password";
        } | {
            default?: string;
            description?: string;
            label?: string;
            name: string;
            /** @default false */
            required: boolean;
            /** @enum {string} */
            type: "text" | "textarea" | "email" | "url";
        } | {
            /** Format: double */
            default?: number;
            description?: string;
            label?: string;
            name: string;
            /** @default false */
            required: boolean;
            /** @enum {string} */
            type: "number";
        } | {
            default?: boolean;
            description?: string;
            label?: string;
            name: string;
            /** @default false */
            required: boolean;
            /** @enum {string} */
            type: "checkbox";
        } | {
            default?: boolean;
            description?: string;
            /** @description What the responder approves, shown as labelled values, such as an email’s To, Subject and Body. */
            details?: {
                label: string;
                value: string;
            }[];
            label?: string;
            name: string;
            /** @default false */
            required: boolean;
            /** @enum {string} */
            type: "confirm";
        } | {
            /** @description The responder may type an answer that is not one of the options. */
            allowOther?: boolean;
            /** @description An option value, or a list of option values when `multiple` is true. */
            default?: string | string[];
            description?: string;
            label?: string;
            /** @description The responder may choose any number of options; the answer is a list. */
            multiple?: boolean;
            name: string;
            options: {
                description?: string;
                label: string;
                recommended?: boolean;
                value: string;
            }[];
            /** @default false */
            required: boolean;
            /** @enum {string} */
            type: "select" | "radio";
        };
        /** @description Each form field defines one input the responder can provide and the type of value it accepts. */
        InputRequestFieldInput: {
            description?: string;
            label?: string;
            name: string;
            required?: boolean;
            /** @enum {string} */
            type: "password";
        } | {
            default?: string;
            description?: string;
            label?: string;
            name: string;
            required?: boolean;
            /** @enum {string} */
            type: "text" | "textarea" | "email" | "url";
        } | {
            /** Format: double */
            default?: number;
            description?: string;
            label?: string;
            name: string;
            required?: boolean;
            /** @enum {string} */
            type: "number";
        } | {
            default?: boolean;
            description?: string;
            label?: string;
            name: string;
            required?: boolean;
            /** @enum {string} */
            type: "checkbox";
        } | {
            default?: boolean;
            description?: string;
            /** @description What the responder approves, shown as labelled values, such as an email’s To, Subject and Body. */
            details?: {
                label: string;
                value: string;
            }[];
            label?: string;
            name: string;
            required?: boolean;
            /** @enum {string} */
            type: "confirm";
        } | {
            /** @description The responder may type an answer that is not one of the options. */
            allowOther?: boolean;
            /** @description An option value, or a list of option values when `multiple` is true. */
            default?: string | string[];
            description?: string;
            label?: string;
            /** @description The responder may choose any number of options; the answer is a list. */
            multiple?: boolean;
            name: string;
            options: {
                description?: string;
                label: string;
                recommended?: boolean;
                value: string;
            }[];
            required?: boolean;
            /** @enum {string} */
            type: "select" | "radio";
        };
        /** @description This person was selected by the tool’s approval rules when the request opened. */
        InputRequestNamedApprover: {
            /** @description Their name, or null when they have none. */
            name: string | null;
            /**
             * Format: uuid
             * @description Their user ID.
             */
            user_id: string;
        };
        /** @description Opaque cursor for the next page; null means there are no more results. */
        InputRequestPageInfo: {
            /** @description Opaque cursor for the next page, or null when there are no more results. */
            next: string | null;
            /**
             * Format: int64
             * @description Project and account inboxes, first page only: how many requests match the filters across every page, for an inbox badge. Omitted when there were too many to count.
             */
            total?: number;
            /**
             * Format: int64
             * @description On the first account inbox page, the number of visible matches confirmed before a count limit stopped the scan. Omitted for exact counts and when no match was confirmed.
             */
            total_at_least?: number;
            /**
             * Format: int64
             * @description With total, for a person: how many of those requests they have not marked read. Omitted whenever total is omitted, and for a credential that acts for no person.
             */
            unread?: number;
        };
        InputRequestRequestedFor: {
            /** @description Avatar of the person, when they have one. */
            avatar_url?: string;
            /**
             * Format: uuid
             * @description ID of the person. Present only when `type` is `user`.
             */
            id?: string;
            /** @description Name of the person when the request was opened, when they have one. */
            name?: string;
            /**
             * @description `user`: a person started the run. Otherwise no person did, and the type says what did: an API key, a service account, a schedule, a webhook or the system.
             * @enum {string}
             */
            type: "user" | "api_key" | "service_account" | "schedule" | "webhook" | "system";
        };
        InputRequestRequester: {
            /** @description ID of the agent that asks. */
            agent_id: string;
            /** @description Agent avatar, when it has one. */
            avatar_url?: string;
            /** @description Agent name when the request was opened. */
            name: string;
            /** @description Project the agent belongs to. */
            project?: {
                /**
                 * Format: uuid
                 * @description Project ID.
                 */
                id: string;
                /** @description Project name. */
                name: string;
                /** @description Project slug. */
                slug: string;
            };
            /**
             * @description Kind of requester. Always `agent`.
             * @enum {string}
             */
            type: "agent";
        };
        /** @description Rules that determine who may answer an input request, including server-resolved exclusions. */
        InputRequestResponderRules: {
            /** @description Who approves, as the gated tool's code names them: a person (`user`), everyone holding an account role (`role`), or an approver list (`list`). Only these people decide the request; the account's Owners and Admins and the project's readers may read it but not decide it. A named person who is not a member of the run's account is left out and recorded in `metadata.dropped_approvers`, and everyone who started the run is left out. If nobody is left, the request is not opened (403 `approval-no-eligible-approvers`), nor if more than 50 are (422 `approval-too-many-approvers`). A `list` entry answers 422 `approval-groups-unsupported` until approver lists are available. */
            approvers?: components["schemas"]["InputRequestApprover"][];
            /**
             * @description `code` when the request's approvers were named in code: only `approvers` decide it, never the project's approvers or the account's Owners and Admins, who may still read it.
             * @enum {string}
             */
            approvers_from?: "code";
            /** @description Who else is asked when nobody decided the request in time (approvals escalation). Needs `approvers`. The request stays open with its deadline unchanged; escalating only adds approvers, once. */
            escalation?: components["schemas"]["InputRequestEscalation"];
            /** @description Nobody who started the run may answer. The run starters may withdraw the request instead. */
            exclude_run_starters?: boolean;
            /** @description Users the server excluded from answering. */
            excluded_user_ids: string[];
            /**
             * Format: int64
             * @description How many different approvers must approve before the call runs; default 1. A single denial settles the request at once (deny wins). Needs `approvers`; fewer people who may approve than this refuses the request when it opens (403 `approval-no-eligible-approvers`).
             */
            quorum?: number;
            /**
             * @description Set by an account approval rule: approving (`approve`), denying (`deny`) or either (`both`) needs a non-empty `comment` value, or the answer is refused with 422 `approval-comment-required`.
             * @enum {string}
             */
            require_comment?: "approve" | "deny" | "both";
            /**
             * @description Project capability the responder must hold.
             * @enum {string}
             */
            required_capability?: "project.approvals.decide";
            /**
             * Format: int64
             * @description The responder must have signed in within this many seconds.
             */
            step_up_seconds?: number;
        };
        /** @description The tool call the input request is about, as visible to the reader. */
        InputRequestToolCall: {
            /** @description What each argument that names a Veryfront resource names, keyed by argument name. A resource the run could not read has no entry. */
            argument_details?: {
                [key: string]: components["schemas"]["InputRequestArgumentDetail"];
            };
            /** @description Each argument's title from the tool's input schema, keyed by argument name. */
            argument_titles?: {
                [key: string]: string;
            };
            /** @description Arguments of that exact call. */
            arguments: {
                [key: string]: unknown;
            };
            /** @description Tool the agent wants to run. */
            name: string;
            /** @description Names of the arguments whose value this read leaves out of `arguments` and `argument_details`, because the tool marks them sensitive and the caller is not among those who read them. `result` and `summary` are left out too, since both can repeat them. Names are spelled as the tool spells them, on GraphQL too, where the keys of `arguments` are camelCase. Absent when nothing is hidden. */
            redacted_arguments?: string[];
            /** @description What the call returned, as the run's chat shows it: the stored tool result, parsed when it is serialized JSON, with password values of a form left out. The run keeps at most 256 KiB of a result; a larger one reads as a `TOOL_RESULT_TOO_LARGE` error. Present only with `status` `succeeded` or `failed`. */
            result?: unknown;
            /**
             * @description What the call did once the request was decided, on a request that gates a call the run makes itself once it is approved. `succeeded` or `failed`: it was approved and ran, and `result` holds what it returned. `not_run`: it was denied, withdrawn or expired, so it never ran. Absent while the request is open, while an approved call has not returned, and on any other request.
             * @enum {string}
             */
            status?: "succeeded" | "failed" | "not_run";
            /** @description The tool's own label for this call, from `_veryfront.summary` in its returned object. One line of at most 200 characters. Absent when omitted, invalid or the result is hidden. */
            summary?: string;
            /** @description The tool's title from its definition. */
            title?: string;
            /** @description Present when parts of the call are left out of this read; only those who may decide the request read them. The run's own starter reads `arguments` and `argument_titles`; `argument_details` is left out of their read and named here. */
            withheld?: components["schemas"]["InputRequestToolCallWithheld"];
        };
        /** @description Present when parts of the call are left out of this read; only those who may decide the request read them. The run's own starter reads `arguments` and `argument_titles`; `argument_details` is left out of their read and named here. */
        InputRequestToolCallWithheld: {
            /** @description Parts of the tool call left out of this read. */
            fields: ("arguments" | "argument_titles" | "argument_details")[];
            /**
             * @description `requester_view`: this is the view of the run's own starter, who reads the call's arguments but not what the deciders read about the resources they name. Whether they may answer it is `can_respond`.
             * @enum {string}
             */
            reason: "requester_view";
        };
        /** @description An existing input request for the run changed. */
        InputRequestUpdatedPayload: {
            /** @description The input request after the change. */
            inputRequest: {
                /** @description Identifier of the input request, shared by its creation and update events. */
                id: string;
            };
            /**
             * @description Identifies this payload as INPUT_REQUEST_UPDATED.
             * @enum {string}
             */
            type: "INPUT_REQUEST_UPDATED";
        };
        /** @description A submitted answer to an input request, with its recorded actor and submission time. */
        InputResponse: {
            /** @description Authenticated principal that submitted the response, or `unavailable` for a historical response without authoritative provenance. */
            actor: components["schemas"]["Actor"] | components["schemas"]["UnavailableActor"];
            /**
             * Format: date-time
             * @description When the response was submitted.
             */
            created_at: string;
            /** @description Names of submitted secret fields omitted from values. */
            redacted_fields?: string[];
            /**
             * Format: uuid
             * @description Unique response ID.
             */
            response_id: string;
            /** @description Submitted values keyed by field name; password values are omitted from reads. */
            values: components["schemas"]["InputValues"];
        };
        InputValues: {
            [key: string]: string | number | boolean | null | string[];
        };
        /** @description A page of matching input requests and its pagination information. */
        ListInputRequestsResponse: {
            /** @description Input requests on this page. */
            data: components["schemas"]["InputRequest"][];
            /** @description Pagination information for the input request list. */
            page_info: components["schemas"]["InputRequestPageInfo"];
        };
        /** @description A page of events with numeric event IDs. */
        ListRunEventsResponse: {
            /** @description Matching rows in the requested order. Each row lists any payload fields omitted on request. */
            data: (components["schemas"]["RunEvent"] | {
                /** Format: date-time */
                created_at: string;
                /**
                 * @description fact for a state change, delta for a streaming fragment.
                 * @enum {string}
                 */
                event_class: "fact" | "delta";
                /** Format: int64 */
                event_id: number;
                event_type: string;
                is_error: boolean;
                omitted_fields: string[];
                /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
                origin_custom_name: string | null;
                /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
                origin_event_type: string;
                /** @description Span containing span_id, or null when the event has no enclosing span. */
                parent_span_id: string | null;
                /** @description The event payload without the keys named by omitted_fields. */
                payload: {
                    [key: string]: unknown;
                };
                /**
                 * Format: uuid
                 * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
                 */
                run_id: string;
                /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
                span_id: string;
                /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
                turn_id: string | null;
                /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
                unrecoverable_fields: string[];
            })[];
            page_info: components["schemas"]["PageInfo"];
        };
        /** @description Catalog of run event types and their visibility rules. */
        ListRunEventTypesResponse: {
            /** @description Event definitions with their fields, status and visibility to viewers. */
            data: {
                custom_names?: string[];
                description: string;
                /** @enum {string} */
                event_class: "fact" | "delta";
                fields: string[];
                group: string | null;
                name: string;
                /** @enum {string} */
                scope: "ag-ui" | "control-plane" | "extension";
                /** @enum {string} */
                status: "active" | "live_only" | "reserved" | "deprecated";
                type: string;
                /** @enum {string} */
                viewer_visibility: "full" | "sanitised" | "type_only";
            }[];
        };
        ListRunsResponse: {
            /** @description Matching runs on this page in the requested order. */
            data: components["schemas"]["Run"][];
            page_info: components["schemas"]["PageInfo"];
        };
        /** @description A snapshot of the messages in the run. */
        MessagesSnapshotPayload: {
            /** @description Ordered messages in the snapshot. */
            messages: {
                [key: string]: unknown;
            }[];
            /**
             * @description Identifies this payload as MESSAGES_SNAPSHOT.
             * @enum {string}
             */
            type: "MESSAGES_SNAPSHOT";
        } & {
            /** @description Ordered messages in the snapshot. */
            messages: {
                /** @description Message content in the format supplied by the runtime. */
                content?: unknown;
                /** @description Identifier of the message in the snapshot. */
                id?: string;
                /** @description Ordered content parts of the message. */
                parts?: {
                    /** @description Kind of message part; additional fields depend on this type. */
                    type: string;
                }[];
                /** @description Role of the message author. */
                role?: string;
            }[];
            /**
             * @description Identifies this payload as MESSAGES_SNAPSHOT.
             * @enum {string}
             */
            type: "MESSAGES_SNAPSHOT";
        };
        /** @description Usage, cost and timing for one completed model call. */
        ModelCallCompletedPayload: {
            /**
             * Format: int64
             * @description Input tokens written to the prompt cache.
             */
            cacheCreationTokens: number;
            /**
             * Format: int64
             * @description Input tokens read from the prompt cache.
             */
            cacheReadTokens: number;
            /** @description Cost of the call in credits, expressed as a decimal string. */
            costCredits: string;
            /**
             * Format: int64
             * @description Input tokens excluding cache reads and writes.
             */
            inputTokens: number;
            /** @description Duration of the call in milliseconds, or null if unavailable. */
            latencyMs: number | null;
            /** @description Model identifier recorded for the call. */
            model: string;
            /** @description Legacy numeric ID of the model context event, or null when no numeric link is recorded. */
            modelCallContextEventId: number | null;
            /**
             * Format: int64
             * @description Output tokens generated by the model.
             */
            outputTokens: number;
            /** @description Provider that handled the model call. */
            provider: string;
            /** @description Request identifier assigned by the provider, or null if unavailable. */
            providerRequestId: string | null;
            /**
             * Format: int64
             * @description Sum of input, output, cache creation and cache read tokens.
             */
            totalTokens: number;
            /**
             * @description Identifies this payload as MODEL_CALL_COMPLETED.
             * @enum {string}
             */
            type: "MODEL_CALL_COMPLETED";
            /**
             * @description Whether the recorded usage is complete, partial or missing.
             * @enum {string}
             */
            usageCaptureStatus: "complete" | "partial" | "missing";
        };
        /** @description The event ID and source used together to retrieve the input sent to a model. */
        ModelCallInputReference: {
            /** @description ID of the captured input event. Keep it as a decimal string to preserve precision. */
            event_id: string;
            /** @description Source URI for the project and model call. Pass it unchanged as the source query parameter to GET /events/{event_id}. */
            source: string;
        };
        /** @description One page of references to model inputs captured during a run. */
        ModelCallInputReferencesPage: {
            /** @description References to captured input events, excluding the inputs themselves. */
            data: components["schemas"]["ModelCallInputReference"][];
            /** @description When has_more is true, pass next_cursor as cursor to the same list for this run. On the last page, next_cursor is null. */
            page_info: {
                has_more: boolean;
                next_cursor: string | null;
            };
        };
        /** @description The event ID and source used together to retrieve usage recorded for a model call. */
        ModelCallUsageReference: {
            /**
             * Format: uuid
             * @description UUID of the event that records usage for this model call.
             */
            event_id: string;
            /** @description Source URI for the project and model call. Pass it unchanged as the source query parameter to GET /events/{event_id}. */
            source: string;
        };
        /** @description One page of references to model call usage events for a run. */
        ModelCallUsageReferencesPage: {
            /** @description References to usage events, excluding token counts and costs. */
            data: components["schemas"]["ModelCallUsageReference"][];
            /** @description When has_more is true, pass next_cursor as cursor to the same list for this run. On the last page, next_cursor is null. */
            page_info: {
                has_more: boolean;
                next_cursor: string | null;
            };
        };
        /** @description Confirmation that the operation succeeded. */
        OkResponse: {
            /**
             * @description Always true when the operation succeeds.
             * @enum {boolean}
             */
            ok: true;
        };
        /** @description Opaque cursor for the next page; null means there are no more results. */
        PageInfo: {
            /** @description Opaque cursor for the next page, or null on the last page. */
            next: string | null;
        };
        PaginationCursor: string;
        /** @description Problem details for a failed run request, including the HTTP status and error code. */
        Problem: {
            /**
             * @description Schedule admission refusal.
             * @enum {string}
             */
            cause?: "schedule_concurrency_forbidden" | "schedule_fire_in_progress" | "schedule_run_limit_reached" | "schedule_publisher_unknown" | "schedule_writer_credential_unusable" | "schedule_integration_not_connected";
            /** @description Machine-readable error code for handling the failure. */
            code: string;
            /** @description Explanation of why this specific request failed. */
            detail?: string;
            /** @description Validation failures with the affected field and a message for each. */
            errors?: {
                field: string;
                message: string;
            }[];
            /** @description URI reference identifying this occurrence of the problem. */
            instance?: string;
            /**
             * Format: int64
             * @description HTTP status code of the error response.
             */
            status: number;
            /** @description Short human-readable summary of the problem type. */
            title: string;
            /** @description Problem type URI reference. */
            type: string;
        };
        ProjectReference: string;
        /** @description Adds a text fragment to a reasoning stream. */
        ReasoningContentPayload: {
            /** @description Text to append to the reasoning stream in arrival order. */
            delta: string;
            /** @description Identifier of the message associated with this reasoning stream. */
            messageId?: string;
            /**
             * @description Identifies this payload as REASONING_CONTENT.
             * @enum {string}
             */
            type: "REASONING_CONTENT";
        } & {
            /**
             * @description Identifies this payload as REASONING_CONTENT.
             * @enum {string}
             */
            type: "REASONING_CONTENT";
        };
        /** @description Ends a reasoning stream. */
        ReasoningEndPayload: {
            /** @description Identifier of the message associated with this reasoning stream. */
            messageId?: string;
            /**
             * @description Identifies this payload as REASONING_END.
             * @enum {string}
             */
            type: "REASONING_END";
        } & {
            /**
             * @description Identifies this payload as REASONING_END.
             * @enum {string}
             */
            type: "REASONING_END";
        };
        /** @description Adds a text fragment to a reasoning message. */
        ReasoningMessageContentPayload: {
            /** @description Text to append to the reasoning message in stream order. */
            delta: string;
            /** @description Identifier of the reasoning message receiving this fragment. */
            messageId: string;
            /**
             * @description Identifies this payload as REASONING_MESSAGE_CONTENT.
             * @enum {string}
             */
            type: "REASONING_MESSAGE_CONTENT";
        } & {
            /**
             * @description Identifies this payload as REASONING_MESSAGE_CONTENT.
             * @enum {string}
             */
            type: "REASONING_MESSAGE_CONTENT";
        };
        /** @description Ends a reasoning message. */
        ReasoningMessageEndPayload: {
            /** @description Identifier of the reasoning message that just ended. */
            messageId: string;
            /**
             * @description Identifies this payload as REASONING_MESSAGE_END.
             * @enum {string}
             */
            type: "REASONING_MESSAGE_END";
        } & {
            /**
             * @description Identifies this payload as REASONING_MESSAGE_END.
             * @enum {string}
             */
            type: "REASONING_MESSAGE_END";
        };
        /** @description Begins a reasoning message. */
        ReasoningMessageStartPayload: {
            /** @description Identifier that links the start, fragments and end of this reasoning message. */
            messageId: string;
            /**
             * @description Identifies this payload as REASONING_MESSAGE_START.
             * @enum {string}
             */
            type: "REASONING_MESSAGE_START";
        } & {
            /**
             * @description Identifies this payload as REASONING_MESSAGE_START.
             * @enum {string}
             */
            type: "REASONING_MESSAGE_START";
        };
        /** @description Begins a reasoning stream. */
        ReasoningStartPayload: {
            /** @description Identifier of the message associated with this reasoning stream. */
            messageId?: string;
            /**
             * @description Identifies this payload as REASONING_START.
             * @enum {string}
             */
            type: "REASONING_START";
        } & {
            /**
             * @description Identifies this payload as REASONING_START.
             * @enum {string}
             */
            type: "REASONING_START";
        };
        /** @description Input for submitting an answer to an input request. */
        RespondToInputRequestRequest: {
            /** @description Answer values keyed by the names of the requested fields. */
            values: components["schemas"]["InputValues"];
        };
        ResumeRunRequest: {
            /**
             * @description Selects the manual resume signal.
             * @enum {string}
             */
            type: "manual";
        } | {
            /** @description Whether the submitted tool result represents an error. */
            is_error?: boolean;
            /** @description A JSON value. */
            result: unknown;
            /** @description ID of the pending tool call receiving the result. */
            tool_call_id: string;
            /**
             * @description Selects the tool_result resume signal.
             * @enum {string}
             */
            type: "tool_result";
        } | {
            /** @description Identifier of the integration whose connection the run is waiting for. */
            integration: string;
            /**
             * @description Selects the integration_connected resume signal.
             * @enum {string}
             */
            type: "integration_connected";
        } | {
            /** @description Whether the approval was granted. */
            approved: boolean;
            /** @description Optional comment accompanying the approval decision. */
            comment?: string;
            /** @description Structured answer for an approval node declared with a responseSchema; validated against it and passed to the next step as the node's data. Rejected when the node declares no responseSchema. */
            data?: unknown;
            /** @description ID of the workflow approval node receiving the decision. */
            node_id: string;
            /**
             * @description Selects the approval resume signal.
             * @enum {string}
             */
            type: "approval";
            /** @description ID of the active workflow wait receiving this signal. */
            wait_id: string;
        } | {
            /** @description Name of the event the workflow is waiting for. */
            name: string;
            /** @description A JSON value. */
            payload?: unknown;
            /**
             * @description Selects the event resume signal.
             * @enum {string}
             */
            type: "event";
            /** @description ID of the active workflow wait receiving this signal. */
            wait_id: string;
        };
        /** @description One execution resource returned by reads, creation, updates, and lifecycle actions. Omit irrelevant fields and empty groups. Errors appear only on failure; parent/root IDs only on child runs; timestamps appear when reached. Output is null until successful finalization. */
        Run: {
            /** @description Files produced by the run. */
            artifacts?: components["schemas"]["RunArtifact"][];
            /**
             * Format: uuid
             * @description Batch containing the run.
             */
            batch_id?: string;
            /** @description Definition-specific execution configuration. */
            config?: {
                [key: string]: unknown;
            };
            /**
             * @description Present and true when the credential may read this run as metadata and usage only: input and output are null, and title, labels, config, logs, failure details, artifacts, schemas, metadata and conversation references are omitted. Absent on a complete run.
             * @enum {boolean}
             */
            content_redacted?: true;
            /** @description Pending control requests and the current wait. */
            control?: {
                cancellation?: components["schemas"]["RunCancellation"];
                pause?: components["schemas"]["RunPause"];
                waiting?: components["schemas"]["RunWait"];
            };
            /**
             * Format: uuid
             * @description Conversation containing the run.
             */
            conversation_id?: string;
            /**
             * Format: date-time
             * @description When the run was accepted.
             */
            created_at: string;
            /** @description Counts and usage across all descendant runs, excluding this run. */
            descendants?: {
                /**
                 * Format: int64
                 * @description Descendants that are pending, running or waiting.
                 */
                active: number;
                /** @description Whether any descendant has failed. */
                has_failures: boolean;
                /**
                 * Format: int64
                 * @description Total descendants at every depth.
                 */
                total: number;
                /** @description Aggregate usage of every descendant, excluding this run. */
                usage?: components["schemas"]["Usage"];
            };
            /** @description Failure details, present only when the run failed. */
            error?: components["schemas"]["RunFailure"];
            /** @description Resolved execution settings and diagnostics. */
            execution?: {
                /**
                 * Format: int64
                 * @description Current or last execution attempt, starting at 1; absent before execution.
                 */
                attempt?: number;
                /**
                 * Format: int64
                 * @description Elapsed time from first start to finish, including waits and retries; null when not finished.
                 */
                duration_ms?: number | null;
                /** @description Runtime process exit code, or null when no exit code was recorded. */
                exit_code?: number | null;
                /**
                 * Format: uuid
                 * @description Current or final execution assignment identity; absent before assignment or when unavailable.
                 */
                id?: string;
                /** @description Captured runtime text logs, when available. */
                logs?: string;
                /**
                 * Format: int64
                 * @description Maximum retries after the first attempt; only retryable failures are retried.
                 */
                retry_limit?: number;
                /** @description Resolved logical runtime selection; main_branch identifies the selected main-branch deployment, not a worker process. */
                runtime?: components["schemas"]["RunRuntime"];
                /** @description Actual process attribution; additive compatibility bridge while runtime retains logical selection. */
                runtime_instance?: {
                    /**
                     * Format: uuid
                     * @description Actual executing process identity.
                     */
                    id: string;
                    /** @enum {string} */
                    mode: "service" | "worker";
                    /** @description Process name captured for this execution. */
                    name?: string;
                };
                /** @description Recorded execution start mode, when available. */
                start_mode?: string;
                /**
                 * Format: int64
                 * @description Deadline for the whole run in seconds, measured from its first start and including retries.
                 */
                timeout_seconds?: number;
                /**
                 * Format: int64
                 * @description Recorded failed tool invocations during this run.
                 */
                tool_error_count?: number;
                /** @description Agent worker that claimed and executed the run; present only on worker-executed runs. */
                worker?: {
                    /**
                     * Format: date-time
                     * @description When the worker claimed the run.
                     */
                    claimed_at: string;
                    /**
                     * Format: uuid
                     * @description Agent worker ID.
                     */
                    id: string;
                    /** @description Agent implementation the worker runs, such as codex; omitted when the worker is gone. */
                    implementation_kind?: string;
                    /** @description Worker display name, omitted when the worker registered without one. */
                    name?: string;
                    /** @description Key the worker registered under, unique per project and kind; omitted when the worker is gone. */
                    worker_key?: string;
                };
            };
            /**
             * Format: date-time
             * @description When the run completed, failed or was cancelled.
             */
            finished_at?: string;
            /**
             * Format: uuid
             * @description Unique run UUID.
             */
            id: string;
            /** @description Business input supplied when the run was created. */
            input: unknown;
            input_message?: components["schemas"]["RunMessageReference"];
            /**
             * Format: uuid
             * @description Conversation message that supplied the input.
             */
            input_message_id?: string;
            /** @description Labels used to organize runs. */
            labels?: components["schemas"]["RunLabels"];
            /** @description Additional resource metadata. */
            metadata?: {
                [key: string]: unknown;
            };
            /** @description Final business output; null until successful finalization. */
            output: unknown;
            /** @description Conversation message containing the result and when it was stored; null when there is none. */
            output_message?: components["schemas"]["RunMessageReference"];
            /**
             * Format: uuid
             * @description Conversation message containing the result.
             */
            output_message_id?: string;
            /**
             * Format: uuid
             * @description Immediate parent run ID, present on child runs.
             */
            parent_run_id?: string;
            /**
             * Format: uuid
             * @description Project containing the run.
             */
            project_id: string;
            /**
             * Format: uuid
             * @description Top-level ancestor run ID, present on child runs.
             */
            root_run_id?: string;
            /** @description Public run ID that run events (metadata.run_id) and runtime tools name. Equals id for runs the server names; older runs keep their run_ ID. */
            run_id: string;
            /**
             * Format: date-time
             * @description When the runtime finished, or when the executor received its terminal event if unstamped. Subtract from finished_at to measure completion delay. Omitted when unknown.
             */
            runtime_completed_at?: string;
            /** @description Pinned schemas for business input and output; null means no declared schema. */
            schemas?: {
                input: {
                    /** @description JSON Schema captured for this run; object schemas and boolean schemas are supported. */
                    schema: boolean | {
                        [key: string]: unknown;
                    };
                    /** @description SHA-256 digest of the pinned schema. */
                    sha256: string;
                } | null;
                output: {
                    /** @description JSON Schema captured for this run; object schemas and boolean schemas are supported. */
                    schema: boolean | {
                        [key: string]: unknown;
                    };
                    /** @description SHA-256 digest of the pinned schema. */
                    sha256: string;
                } | null;
            };
            /**
             * Format: date-time
             * @description When the first execution attempt started, omitted before execution.
             */
            started_at?: string;
            /**
             * @description Current execution state.
             * @enum {string}
             */
            status: "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled";
            /** @description Execution definition; its ID may be null only on historical runs. */
            target: components["schemas"]["HistoricalRunTarget"];
            /** @description Orchestration task ID, distinct from the execution definition. */
            task_id?: string;
            /** @description Display title, omitted when unset. */
            title?: string;
            /** @description How execution was initiated. */
            trigger?: components["schemas"]["RunTrigger"];
            /**
             * Format: date-time
             * @description When the run record itself last changed. Usage changes do not advance it; read usage from the usage fields of the run.
             */
            updated_at: string;
            /** @description Usage when available; unknown measurements are null. */
            usage?: components["schemas"]["Usage"];
        };
        /** @description Agent run activity for the selected period, with time series, breakdowns and recent runs. */
        RunAnalytics: {
            /** @description Dimensions used to split each time bucket. Omitted when no grouping was requested. */
            group_by?: "project"[];
            /** @description Inference usage records counted by provider and model. One run can use a model multiple times. */
            models: {
                /**
                 * Format: double
                 * @description Number of uses.
                 */
                count: number;
                /** @description AI model identifier. */
                model: string;
                /** @description AI provider. */
                provider: string;
            }[];
            /** @description Counts of matching runs by project, including runs with no project. */
            projects: {
                /**
                 * Format: double
                 * @description Number of matching records.
                 */
                count: number;
                /**
                 * Format: uuid
                 * @description Project ID, or null for unscoped usage.
                 */
                project_id: string | null;
                /** @description Project display name. */
                project_name: string;
                /** @description Project slug, or null when unavailable. */
                project_slug: string | null;
            }[];
            /** @description Up to five recent matching runs. Deleted runs and runs the caller cannot read are omitted. */
            recent_runs: components["schemas"]["Run"][];
            /** @description Account or user whose activity is reported and any restriction to one project. */
            scope?: {
                /** Format: uuid */
                account_id: string;
                /** @enum {string} */
                kind: "account";
                /** Format: uuid */
                project_id: string | null;
            } | {
                /** @enum {string} */
                kind: "user";
                /** Format: uuid */
                project_id: string | null;
                /** Format: uuid */
                user_id: string;
            };
            /** @description Run counts by creation time, including zero counts for empty buckets. */
            series: {
                /** Format: date-time */
                bucket_start: string;
                /** Format: double */
                completed_runs: number;
                /** Format: double */
                failed_runs: number;
                groups?: {
                    /** Format: double */
                    completed_runs: number;
                    dimensions: {
                        /** Format: uuid */
                        project_id: string | null;
                    };
                    /** Format: double */
                    failed_runs: number;
                    /** Format: double */
                    runs: number;
                }[];
                /** Format: double */
                runs: number;
                /** @description Current status counts for runs created in this bucket. Absent statuses have zero runs. */
                statuses: {
                    /**
                     * Format: double
                     * @description Number of matching records.
                     */
                    count: number;
                    /** @description Status or outcome label. */
                    status: string;
                }[];
            }[];
            /** @description Counts of matching runs by current status. */
            statuses: {
                /**
                 * Format: double
                 * @description Number of matching records.
                 */
                count: number;
                /** @description Status or outcome label. */
                status: string;
            }[];
            /** @description Run counts and durations in milliseconds for the selected period and any comparison period. */
            summary: {
                /** @description Mean finished-run duration in milliseconds. */
                average_duration_ms: number | null;
                /**
                 * Format: double
                 * @description Matching runs currently completed.
                 */
                completed_runs: number;
                /**
                 * Format: double
                 * @description Matching runs currently failed.
                 */
                failed_runs: number;
                /**
                 * Format: date-time
                 * @description Latest matching run creation timestamp.
                 */
                last_run_at: string | null;
                /** @description 95th percentile finished-run duration in milliseconds. */
                p95_duration_ms: number | null;
                /** @description Run statistics for the preceding period when compare is set to previous_period. */
                previous?: {
                    /** @description Mean finished-run duration in milliseconds. */
                    average_duration_ms: number | null;
                    /**
                     * Format: double
                     * @description Matching runs currently completed.
                     */
                    completed_runs: number;
                    /**
                     * Format: double
                     * @description Matching runs currently failed.
                     */
                    failed_runs: number;
                    /**
                     * Format: date-time
                     * @description Latest matching run creation timestamp.
                     */
                    last_run_at: string | null;
                    /** @description 95th percentile finished-run duration in milliseconds. */
                    p95_duration_ms: number | null;
                    /**
                     * Format: double
                     * @description Agent runs created in the selected interval.
                     */
                    total_runs: number;
                };
                /**
                 * Format: double
                 * @description Agent runs created in the selected interval.
                 */
                total_runs: number;
            };
            /** @description Reporting period, bucket boundaries and optional comparison period. */
            timeframe: {
                /**
                 * Format: int64
                 * @description Number of time buckets that overlap this period, including buckets with no usage.
                 */
                bucket_count: number;
                /**
                 * Format: date-time
                 * @description Inclusive start.
                 */
                from: string;
                /**
                 * @description Bucket interval in UTC hours, local days, weeks starting Monday, or calendar months.
                 * @enum {string}
                 */
                granularity: "hour" | "day" | "week" | "month";
                /** @description Preceding period used for comparison when compare is set to previous_period. */
                previous?: {
                    /**
                     * Format: int64
                     * @description Number of time buckets that overlap this period, including buckets with no usage.
                     */
                    bucket_count: number;
                    /**
                     * Format: date-time
                     * @description Inclusive start.
                     */
                    from: string;
                    /**
                     * @description Bucket interval in UTC hours, local days, weeks starting Monday, or calendar months.
                     * @enum {string}
                     */
                    granularity: "hour" | "day" | "week" | "month";
                    /** @description Time zone used to determine local calendar boundaries. */
                    timezone: string;
                    /**
                     * Format: date-time
                     * @description Exclusive end.
                     */
                    to: string;
                };
                /** @description Time zone used to determine local calendar boundaries. */
                timezone: string;
                /**
                 * Format: date-time
                 * @description Exclusive end.
                 */
                to: string;
            };
            /** @description Run counts by recorded waiting tool name. Runs without a waiting tool name are excluded. */
            tools: {
                /**
                 * Format: double
                 * @description Runs with this recorded waiting tool.
                 */
                count: number;
                /** @description Recorded waiting tool name. */
                name: string;
            }[];
        };
        /** @description An immutable file reference authorized through the run’s project and conversation permissions. */
        RunArtifact: {
            /** @description Immutable artifact identifier. */
            artifact_id: string;
            /**
             * Format: uri
             * @description Authorized artifact URL.
             */
            href: string;
            /** @description File media type. */
            media_type: string;
            /** @description SHA-256 digest of the file. */
            sha256: string;
            /**
             * Format: int64
             * @description File size in bytes.
             */
            size_bytes: number;
            /** @description Artifact kind. */
            type: string;
        };
        RunCancellation: {
            /**
             * Format: date-time
             * @description Time cancellation was requested.
             */
            requested_at: string;
            /**
             * Format: date-time
             * @description Time the runtime confirmed its stop; null until confirmed.
             */
            stopped_at: string | null;
        };
        /** @description Minimal admission receipt for a caller who cannot read the created run. No private fields are disclosed. */
        RunCreationReceipt: {
            /**
             * Format: uuid
             * @description UUID of the admitted run (a full run calls it id). A receipt carries no public run ID.
             */
            run_id: string;
            /**
             * @description Current execution state.
             * @enum {string}
             */
            status: "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled";
        };
        /** @description An error reported during a run. */
        RunErrorPayload: {
            /** @description Machine-readable error code. */
            code?: string;
            /** @description Human-readable explanation of the error. */
            message?: string;
            /** @description Additional error details supplied by the runtime. */
            metadata?: {
                [key: string]: unknown;
            };
            /** @description Identifier of the run that encountered the error. */
            runId?: string;
            /**
             * @description Identifies this payload as RUN_ERROR.
             * @enum {string}
             */
            type: "RUN_ERROR";
        } & {
            /** @enum {string} */
            type: "RUN_ERROR";
        };
        RunEvent: {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "RUN_STARTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunStartedPayload"] | {
                /** @enum {string} */
                type: "RUN_STARTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "RUN_FINISHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunFinishedPayload"] | {
                /** @enum {string} */
                type: "RUN_FINISHED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "RUN_ERROR";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunErrorPayload"] | {
                /** @enum {string} */
                type: "RUN_ERROR";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TEXT_MESSAGE_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["TextMessageStartPayload"] | {
                /** @enum {string} */
                type: "TEXT_MESSAGE_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TEXT_MESSAGE_CONTENT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["TextMessageContentPayload"] | {
                /** @enum {string} */
                type: "TEXT_MESSAGE_CONTENT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TEXT_MESSAGE_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["TextMessageEndPayload"] | {
                /** @enum {string} */
                type: "TEXT_MESSAGE_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TOOL_CALL_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallStartPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TOOL_CALL_ARGS";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallArgsPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_ARGS";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TOOL_CALL_CHUNK";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallChunkPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_CHUNK";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TOOL_CALL_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallEndPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TOOL_CALL_RESULT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallResultPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_RESULT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "STATE_SNAPSHOT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StateSnapshotPayload"] | {
                /** @enum {string} */
                type: "STATE_SNAPSHOT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "STATE_DELTA";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StateDeltaPayload"] | {
                /** @enum {string} */
                type: "STATE_DELTA";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "MESSAGES_SNAPSHOT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["MessagesSnapshotPayload"] | {
                /** @enum {string} */
                type: "MESSAGES_SNAPSHOT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "STEP_STARTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StepStartedPayload"] | {
                /** @enum {string} */
                type: "STEP_STARTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "STEP_FINISHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StepFinishedPayload"] | {
                /** @enum {string} */
                type: "STEP_FINISHED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "REASONING_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningStartPayload"] | {
                /** @enum {string} */
                type: "REASONING_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "REASONING_MESSAGE_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningMessageStartPayload"] | {
                /** @enum {string} */
                type: "REASONING_MESSAGE_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "REASONING_MESSAGE_CONTENT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningMessageContentPayload"] | {
                /** @enum {string} */
                type: "REASONING_MESSAGE_CONTENT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "REASONING_MESSAGE_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningMessageEndPayload"] | {
                /** @enum {string} */
                type: "REASONING_MESSAGE_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "REASONING_CONTENT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningContentPayload"] | {
                /** @enum {string} */
                type: "REASONING_CONTENT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "REASONING_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningEndPayload"] | {
                /** @enum {string} */
                type: "REASONING_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "ACTIVITY_SNAPSHOT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ActivitySnapshotPayload"] | {
                /** @enum {string} */
                type: "ACTIVITY_SNAPSHOT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "ACTIVITY_DELTA";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ActivityDeltaPayload"] | {
                /** @enum {string} */
                type: "ACTIVITY_DELTA";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_TASK_INPUT_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunTaskInputAcceptedPayload"] | components["schemas"]["AgentRunTaskInputAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_TASK_INPUT_ADMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunTaskInputAdmittedPayload"] | components["schemas"]["AgentRunTaskInputAdmittedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_AUTHORIZATION_SEALED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunAuthorizationSealedPayload"] | components["schemas"]["AgentRunAuthorizationSealedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_REQUEST_ENQUEUED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRequestEnqueuedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_REQUEST_ENQUEUED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_DEFAULT_CHAT_START_ENQUEUED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunDefaultChatStartEnqueuedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_DEFAULT_CHAT_START_ENQUEUED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_RESULT_SUBMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolResultSubmittedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_TOOL_RESULT_SUBMITTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_RESULT_DELIVERY_FAILED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolResultDeliveryFailedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_TOOL_RESULT_DELIVERY_FAILED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_INTEGRATION_CONNECTION_REFUSED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunIntegrationConnectionRefusedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_INTEGRATION_CONNECTION_REFUSED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_DELEGATION_UNAVAILABLE";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunDelegationUnavailablePayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_DELEGATION_UNAVAILABLE";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_RUNTIME_OWNER_BOUND";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRuntimeOwnerBoundPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_RUNTIME_OWNER_BOUND";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_WORKER_EXECUTION_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunWorkerExecutionAcceptedPayload"] | components["schemas"]["AgentRunWorkerExecutionAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_RUNTIME_INVOKE_RETRIED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRuntimeInvokeRetriedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_RUNTIME_INVOKE_RETRIED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_CONTEXT_COMPACTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunContextCompactedPayload"] | components["schemas"]["AgentRunContextCompactedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolExposureCheckpointedPayload"] | components["schemas"]["AgentRunToolExposureCheckpointedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunProviderReplayCheckpointedPayloadRead"] | components["schemas"]["AgentRunProviderReplayCheckpointedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_PROVIDER_REPLAY_TURN_STARTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunProviderReplayTurnStartedPayload"] | components["schemas"]["AgentRunProviderReplayTurnStartedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunProviderReplayTurnFinishedPayload"] | components["schemas"]["AgentRunProviderReplayTurnFinishedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunModelCallContextRecordedPayloadRead"] | components["schemas"]["AgentRunModelCallContextRecordedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_MODEL_CALL_PROVIDER_ATTEMPT_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunModelCallProviderAttemptRecordedPayload"] | components["schemas"]["AgentRunModelCallProviderAttemptRecordedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunControlPlaneDispatchAcceptedPayloadRead"] | components["schemas"]["AgentRunControlPlaneDispatchAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_DETACHED_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunDetachedAcceptedPayload"] | components["schemas"]["AgentRunDetachedAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_INVOKE_AGENT_BILLING_MODE_RETAINED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunInvokeAgentBillingModeRetainedPayload"] | components["schemas"]["AgentRunInvokeAgentBillingModeRetainedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_BILLING_USAGE_RETAINED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunBillingUsageRetainedPayload"] | components["schemas"]["AgentRunBillingUsageRetainedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunReplayedUploadsSealedPayload"] | components["schemas"]["AgentRunReplayedUploadsSealedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_CALL_ADMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolCallAdmittedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_TOOL_CALL_ADMITTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_REQUEST_PROVENANCE_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRequestProvenanceRecordedPayload"] | components["schemas"]["AgentRunRequestProvenanceRecordedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "AGENT_RUN_EXECUTION_START_OBSERVED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunExecutionStartObservedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_EXECUTION_START_OBSERVED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "TOOL_CALL_STATUS_CHANGED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallStatusChangedPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_STATUS_CHANGED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "INPUT_REQUEST_CREATED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["InputRequestCreatedPayload"] | {
                /** @enum {string} */
                type: "INPUT_REQUEST_CREATED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "INPUT_REQUEST_UPDATED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["InputRequestUpdatedPayload"] | {
                /** @enum {string} */
                type: "INPUT_REQUEST_UPDATED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "CHILD_RUN_STATUS_CHANGED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ChildRunStatusChangedPayload"] | {
                /** @enum {string} */
                type: "CHILD_RUN_STATUS_CHANGED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "MODEL_CALL_COMPLETED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ModelCallCompletedPayload"] | {
                /** @enum {string} */
                type: "MODEL_CALL_COMPLETED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "RUN_PARKED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunParkedPayload"] | {
                /** @enum {string} */
                type: "RUN_PARKED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "RUN_LOG_CAPTURED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunLogCapturedPayload"] | {
                /** @enum {string} */
                type: "RUN_LOG_CAPTURED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "STREAM_HEARTBEAT_EMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StreamHeartbeatEmittedPayload"] | {
                /** @enum {string} */
                type: "STREAM_HEARTBEAT_EMITTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "URL_CITED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["UrlCitedPayload"] | {
                /** @enum {string} */
                type: "URL_CITED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "DOCUMENT_CITED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["DocumentCitedPayload"] | {
                /** @enum {string} */
                type: "DOCUMENT_CITED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "FILE_ATTACHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["FileAttachedPayload"] | {
                /** @enum {string} */
                type: "FILE_ATTACHED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "FILES_CHANGED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["FilesChangedPayload"] | {
                /** @enum {string} */
                type: "FILES_CHANGED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            /** @enum {string} */
            event_type: "RUNTIME_EVENT_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RuntimeEventRecordedPayload"] | {
                /** @enum {string} */
                type: "RUNTIME_EVENT_RECORDED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            /** Format: int64 */
            event_id: number;
            event_type: string;
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            /** @description Payload of an unrecognized historical or future event. */
            payload: unknown;
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        };
        /** @description Replay events with a continuation cursor. For task and workflow histories over 5000 events or 10 MiB, use paginated event reads. */
        RunEventSnapshot: {
            /**
             * Format: int64
             * @description Cursor for continuing event reads after this snapshot.
             */
            after_event_id: number;
            /** @description Events in replay order up to the snapshot cutoff. */
            events: components["schemas"]["RunSnapshotEvent"][];
        };
        /** @description Counts and time bounds for the run events that match the request filters. */
        RunEventSummary: {
            /** @description Half-open time buckets `[start, end)` covering `first_event_at` through `last_event_at + 1 ms`. Boundaries use whole milliseconds; widths differ by at most 1 ms. Boundaries can be passed directly as the event-list `start` and `end` filters. The bucket count cannot exceed the span in milliseconds. Empty if no events match. */
            buckets: {
                /** Format: int64 */
                count: number;
                /** Format: date-time */
                end: string;
                /** Format: int64 */
                error_count: number;
                /** Format: date-time */
                start: string;
            }[];
            /** @description Counts of matching state changes (fact) and streaming fragments (delta). */
            by_event_class: {
                /** Format: int64 */
                delta: number;
                /** Format: int64 */
                fact: number;
            };
            /** @description Event class, total count and error count for each matching event type. */
            by_event_type: {
                /** Format: int64 */
                count: number;
                /** Format: int64 */
                error_count: number;
                /**
                 * @description fact for a state change, delta for a streaming fragment.
                 * @enum {string}
                 */
                event_class: "fact" | "delta";
                event_type: string;
            }[];
            /**
             * Format: int64
             * @description Number of matching events classified as errors.
             */
            error_count: number;
            /**
             * Format: date-time
             * @description Earliest creation time among matching events, or null if none match.
             */
            first_event_at: string | null;
            /** @description Legacy numeric bound; null when empty or outside the JavaScript safe integer range. Use first_event_id_exact. */
            first_event_id: number | null;
            /** @description Exact decimal storage event ID; null only when no events match. Optional while older servers are being upgraded. */
            first_event_id_exact?: string | null;
            /**
             * Format: date-time
             * @description Latest creation time among matching events, or null if none match.
             */
            last_event_at: string | null;
            /** @description Legacy numeric bound; null when empty or outside the JavaScript safe integer range. Use last_event_id_exact. */
            last_event_id: number | null;
            /** @description Exact decimal storage event ID; null only when no events match. Optional while older servers are being upgraded. */
            last_event_id_exact?: string | null;
            /**
             * Format: uuid
             * @description ID of the run whose events were queried.
             */
            run_id: string;
            /**
             * Format: int64
             * @description Number of events that match the filters.
             */
            total: number;
        };
        /** @description A short-lived event-append credential for the target child run; never grants finalization, heartbeat, or child creation. */
        RunEventToken: {
            /**
             * Format: date-time
             * @description Time at which the token expires.
             */
            expires_at: string;
            /** @description The only permission granted is run.events.append for this child run. */
            permissions: "run.events.append"[];
            /**
             * Format: uuid
             * @description ID of the child run this token can write to.
             */
            run_id: string;
            /** @description Credential to send as a bearer token in the Authorization header when appending events to the child run. */
            token: string;
            /**
             * @description Authorization scheme for the token. Always Bearer.
             * @enum {string}
             */
            token_type: "Bearer";
        };
        /** @description Optional execution overrides; unsupported overrides return 400 before admission. Retry policy only repeats retryable failures. */
        RunExecutionOptions: {
            /**
             * Format: int64
             * @description Maximum retries after the first attempt, restricted to retryable failures.
             */
            retry_limit?: number;
            /** @description Deployment or registered runtime override; omit to use the definition default. */
            runtime?: components["schemas"]["RunRuntime"];
            /**
             * Format: int64
             * @description Whole-run deadline in seconds, including retries; unsupported target overrides are refused.
             */
            timeout_seconds?: number;
        };
        RunFailure: {
            /** @description Stable failure code. */
            code: string;
            /** @description Additional failure details. */
            details?: {
                [key: string]: unknown;
            };
            /** @description Human-readable failure message. */
            message: string;
        };
        /** @description The run finished executing. */
        RunFinishedPayload: {
            /** @description Details reported at the end of the run, such as token usage and duration. */
            metadata?: {
                [key: string]: unknown;
            };
            /** @description Identifier of the run that finished. */
            runId?: string;
            /**
             * @description Identifies this payload as RUN_FINISHED.
             * @enum {string}
             */
            type: "RUN_FINISHED";
        } & {
            /**
             * @description Identifies this payload as RUN_FINISHED.
             * @enum {string}
             */
            type: "RUN_FINISHED";
        };
        /** @description Confirmation of a run lease renewal. */
        RunHeartbeat: {
            /**
             * Format: date-time
             * @description Lease expiry as an ISO 8601 timestamp with offset.
             */
            expires_at: string;
            /**
             * Format: uuid
             * @description UUID of the run whose lease was renewed.
             */
            run_id: string;
        };
        /** @description Labels used to organize runs. */
        RunLabels: {
            [key: string]: string;
        };
        /** @description The runtime captured log output during a run. */
        RunLogCapturedPayload: {
            /** @description Log text captured from the running task or workflow. */
            logs: string;
            /**
             * @description Identifies this payload as RUN_LOG_CAPTURED.
             * @enum {string}
             */
            type: "RUN_LOG_CAPTURED";
        };
        /** @description Conversation message that supplied the input and when it was stored; null when there is none. */
        RunMessageReference: {
            /**
             * Format: date-time
             * @description When the message was stored.
             */
            created_at: string;
            /**
             * Format: uuid
             * @description Conversation message ID.
             */
            id: string;
        } | null;
        /** @description The run paused while waiting for integration authentication. */
        RunParkedPayload: {
            /**
             * Format: int64
             * @description Last event cursor reached before the pause. Use it to resume the stream.
             */
            lastEventId: number;
            /** @description Reason the run cannot continue yet. */
            reason: string;
            /** @description Identifier of the paused run. */
            runId: string;
            /**
             * @description Identifies this payload as RUN_PARKED.
             * @enum {string}
             */
            type: "RUN_PARKED";
        };
        /** @description When a pause was requested; control.waiting confirms when execution is paused. */
        RunPause: {
            /**
             * Format: date-time
             * @description Time the pause was requested.
             */
            requested_at: string;
        };
        /** @description Select an authorized deployment or registered runtime; omit to use the definition default. */
        RunRuntime: {
            /**
             * @description Runtime selection kind.
             * @enum {string}
             */
            type: "main_branch";
        } | {
            /**
             * Format: uuid
             * @description Environment UUID.
             */
            id: string;
            /**
             * @description Runtime selection kind.
             * @enum {string}
             */
            type: "environment";
        } | {
            /**
             * Format: uuid
             * @description Preview branch UUID.
             */
            id: string;
            /**
             * @description Runtime selection kind.
             * @enum {string}
             */
            type: "preview_branch";
        } | {
            /** @description Registered runtime identifier. */
            id: string;
            /**
             * @description Runtime selection kind.
             * @enum {string}
             */
            type: "registered";
        };
        RunSnapshotEvent: {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "RUN_STARTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunStartedPayload"] | {
                /** @enum {string} */
                type: "RUN_STARTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "RUN_FINISHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunFinishedPayload"] | {
                /** @enum {string} */
                type: "RUN_FINISHED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "RUN_ERROR";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunErrorPayload"] | {
                /** @enum {string} */
                type: "RUN_ERROR";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TEXT_MESSAGE_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["TextMessageStartPayload"] | {
                /** @enum {string} */
                type: "TEXT_MESSAGE_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TEXT_MESSAGE_CONTENT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["TextMessageContentPayload"] | {
                /** @enum {string} */
                type: "TEXT_MESSAGE_CONTENT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TEXT_MESSAGE_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["TextMessageEndPayload"] | {
                /** @enum {string} */
                type: "TEXT_MESSAGE_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TOOL_CALL_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallStartPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TOOL_CALL_ARGS";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallArgsPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_ARGS";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TOOL_CALL_CHUNK";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallChunkPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_CHUNK";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TOOL_CALL_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallEndPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TOOL_CALL_RESULT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallResultPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_RESULT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "STATE_SNAPSHOT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StateSnapshotPayload"] | {
                /** @enum {string} */
                type: "STATE_SNAPSHOT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "STATE_DELTA";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StateDeltaPayload"] | {
                /** @enum {string} */
                type: "STATE_DELTA";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "MESSAGES_SNAPSHOT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["MessagesSnapshotPayload"] | {
                /** @enum {string} */
                type: "MESSAGES_SNAPSHOT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "STEP_STARTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StepStartedPayload"] | {
                /** @enum {string} */
                type: "STEP_STARTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "STEP_FINISHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StepFinishedPayload"] | {
                /** @enum {string} */
                type: "STEP_FINISHED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "REASONING_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningStartPayload"] | {
                /** @enum {string} */
                type: "REASONING_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "REASONING_MESSAGE_START";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningMessageStartPayload"] | {
                /** @enum {string} */
                type: "REASONING_MESSAGE_START";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "REASONING_MESSAGE_CONTENT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningMessageContentPayload"] | {
                /** @enum {string} */
                type: "REASONING_MESSAGE_CONTENT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "REASONING_MESSAGE_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningMessageEndPayload"] | {
                /** @enum {string} */
                type: "REASONING_MESSAGE_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "REASONING_CONTENT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningContentPayload"] | {
                /** @enum {string} */
                type: "REASONING_CONTENT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "REASONING_END";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ReasoningEndPayload"] | {
                /** @enum {string} */
                type: "REASONING_END";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "ACTIVITY_SNAPSHOT";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ActivitySnapshotPayload"] | {
                /** @enum {string} */
                type: "ACTIVITY_SNAPSHOT";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "ACTIVITY_DELTA";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ActivityDeltaPayload"] | {
                /** @enum {string} */
                type: "ACTIVITY_DELTA";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_TASK_INPUT_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunTaskInputAcceptedPayload"] | components["schemas"]["AgentRunTaskInputAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_TASK_INPUT_ADMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunTaskInputAdmittedPayload"] | components["schemas"]["AgentRunTaskInputAdmittedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_AUTHORIZATION_SEALED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunAuthorizationSealedPayload"] | components["schemas"]["AgentRunAuthorizationSealedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_REQUEST_ENQUEUED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRequestEnqueuedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_REQUEST_ENQUEUED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_DEFAULT_CHAT_START_ENQUEUED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunDefaultChatStartEnqueuedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_DEFAULT_CHAT_START_ENQUEUED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_RESULT_SUBMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolResultSubmittedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_TOOL_RESULT_SUBMITTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_RESULT_DELIVERY_FAILED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolResultDeliveryFailedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_TOOL_RESULT_DELIVERY_FAILED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_INTEGRATION_CONNECTION_REFUSED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunIntegrationConnectionRefusedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_INTEGRATION_CONNECTION_REFUSED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_DELEGATION_UNAVAILABLE";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunDelegationUnavailablePayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_DELEGATION_UNAVAILABLE";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_RUNTIME_OWNER_BOUND";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRuntimeOwnerBoundPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_RUNTIME_OWNER_BOUND";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_WORKER_EXECUTION_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunWorkerExecutionAcceptedPayload"] | components["schemas"]["AgentRunWorkerExecutionAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_RUNTIME_INVOKE_RETRIED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRuntimeInvokeRetriedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_RUNTIME_INVOKE_RETRIED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_CONTEXT_COMPACTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunContextCompactedPayload"] | components["schemas"]["AgentRunContextCompactedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_EXPOSURE_CHECKPOINTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolExposureCheckpointedPayload"] | components["schemas"]["AgentRunToolExposureCheckpointedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_PROVIDER_REPLAY_CHECKPOINTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunProviderReplayCheckpointedPayloadRead"] | components["schemas"]["AgentRunProviderReplayCheckpointedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_PROVIDER_REPLAY_TURN_STARTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunProviderReplayTurnStartedPayload"] | components["schemas"]["AgentRunProviderReplayTurnStartedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_PROVIDER_REPLAY_TURN_FINISHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunProviderReplayTurnFinishedPayload"] | components["schemas"]["AgentRunProviderReplayTurnFinishedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunModelCallContextRecordedPayloadRead"] | components["schemas"]["AgentRunModelCallContextRecordedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_MODEL_CALL_PROVIDER_ATTEMPT_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunModelCallProviderAttemptRecordedPayload"] | components["schemas"]["AgentRunModelCallProviderAttemptRecordedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_CONTROL_PLANE_DISPATCH_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunControlPlaneDispatchAcceptedPayloadRead"] | components["schemas"]["AgentRunControlPlaneDispatchAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_DETACHED_ACCEPTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunDetachedAcceptedPayload"] | components["schemas"]["AgentRunDetachedAcceptedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_INVOKE_AGENT_BILLING_MODE_RETAINED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunInvokeAgentBillingModeRetainedPayload"] | components["schemas"]["AgentRunInvokeAgentBillingModeRetainedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_BILLING_USAGE_RETAINED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunBillingUsageRetainedPayload"] | components["schemas"]["AgentRunBillingUsageRetainedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_REPLAYED_UPLOADS_SEALED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunReplayedUploadsSealedPayload"] | components["schemas"]["AgentRunReplayedUploadsSealedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_TOOL_CALL_ADMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunToolCallAdmittedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_TOOL_CALL_ADMITTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_REQUEST_PROVENANCE_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunRequestProvenanceRecordedPayload"] | components["schemas"]["AgentRunRequestProvenanceRecordedPayloadRedacted"];
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "AGENT_RUN_EXECUTION_START_OBSERVED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["AgentRunExecutionStartObservedPayload"] | {
                /** @enum {string} */
                type: "AGENT_RUN_EXECUTION_START_OBSERVED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "TOOL_CALL_STATUS_CHANGED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ToolCallStatusChangedPayload"] | {
                /** @enum {string} */
                type: "TOOL_CALL_STATUS_CHANGED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "INPUT_REQUEST_CREATED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["InputRequestCreatedPayload"] | {
                /** @enum {string} */
                type: "INPUT_REQUEST_CREATED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "INPUT_REQUEST_UPDATED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["InputRequestUpdatedPayload"] | {
                /** @enum {string} */
                type: "INPUT_REQUEST_UPDATED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "CHILD_RUN_STATUS_CHANGED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ChildRunStatusChangedPayload"] | {
                /** @enum {string} */
                type: "CHILD_RUN_STATUS_CHANGED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "MODEL_CALL_COMPLETED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["ModelCallCompletedPayload"] | {
                /** @enum {string} */
                type: "MODEL_CALL_COMPLETED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "RUN_PARKED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunParkedPayload"] | {
                /** @enum {string} */
                type: "RUN_PARKED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "RUN_LOG_CAPTURED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RunLogCapturedPayload"] | {
                /** @enum {string} */
                type: "RUN_LOG_CAPTURED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "STREAM_HEARTBEAT_EMITTED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["StreamHeartbeatEmittedPayload"] | {
                /** @enum {string} */
                type: "STREAM_HEARTBEAT_EMITTED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "URL_CITED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["UrlCitedPayload"] | {
                /** @enum {string} */
                type: "URL_CITED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "DOCUMENT_CITED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["DocumentCitedPayload"] | {
                /** @enum {string} */
                type: "DOCUMENT_CITED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "FILE_ATTACHED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["FileAttachedPayload"] | {
                /** @enum {string} */
                type: "FILE_ATTACHED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "FILES_CHANGED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["FilesChangedPayload"] | {
                /** @enum {string} */
                type: "FILES_CHANGED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            /** @enum {string} */
            event_type: "RUNTIME_EVENT_RECORDED";
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            payload: components["schemas"]["RuntimeEventRecordedPayload"] | {
                /** @enum {string} */
                type: "RUNTIME_EVENT_RECORDED";
            };
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        } | {
            /** Format: date-time */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class: "fact" | "delta";
            event_id: number | null;
            event_type: string;
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id: string | null;
            /** @description Payload of an unrecognized historical or future event. */
            payload: unknown;
            /**
             * Format: uuid
             * @description Run the event belongs to. With include_descendants a page mixes runs, so each row keeps its own.
             */
            run_id: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields: string[];
        };
        /** @description The run began executing. */
        RunStartedPayload: {
            /** @description Identifier of the run that started. */
            runId?: string;
            /**
             * @description Identifies this payload as RUN_STARTED.
             * @enum {string}
             */
            type: "RUN_STARTED";
        } & {
            /**
             * @description Identifies this payload as RUN_STARTED.
             * @enum {string}
             */
            type: "RUN_STARTED";
        };
        /** @description Native event payload from the run stream. Only the type remains when details are redacted. */
        RunStreamEvent: {
            /** @description Event type that identifies the payload format. */
            type: string;
        } & {
            [key: string]: unknown;
        };
        /** @description One server-sent event in the default run stream, with its payload and reconnect cursor. */
        RunStreamFrame: {
            /**
             * Format: date-time
             * @description Stored UTC timestamp, or null when no valid time is available.
             */
            created_at: string | null;
            /**
             * @description fact for a state change, delta for a streaming fragment.
             * @enum {string}
             */
            event_class?: "fact" | "delta";
            /** @description Durable reconnect cursor; null for transient frames. */
            event_id: number | null;
            /** @description Stored event type used for the SSE event name. */
            event_type: string;
            /** @description Error classification from the stored row. */
            is_error: boolean;
            /** @description Name a CUSTOM row was stored under, or null when the row was stored under a catalogued type. */
            origin_custom_name?: string | null;
            /** @description Type the event was stored under, which differs from its served type for a rewritten legacy row. */
            origin_event_type?: string;
            /** @description Span containing span_id, or null when the event has no enclosing span. */
            parent_span_id?: string | null;
            /** @description Native event data, which may contain only the type when details are redacted. */
            payload: components["schemas"]["RunStreamEvent"];
            /** @description Identifier of the run that emitted the event. */
            run_id?: string;
            /** @description Span the event belongs to: tool:<tool_call_id>, message:<message_id>, message:<message_id>:reasoning:<n>, step:<step_id>, input_request:<id> or run:<run_id>. */
            span_id?: string;
            /** @description Assistant turn the event belongs to, as message:<message_id>, or null when it belongs to no turn. */
            turn_id?: string | null;
            /** @description Fields whose original values could not be recovered. They may be omitted or contain substitute values. */
            unrecoverable_fields?: string[];
        };
        /** @description Definition executed by this run. */
        RunTarget: {
            /** @description Definition ID without a kind prefix, such as health-check rather than task:health-check. */
            id: string;
            /**
             * @description Kind of execution definition.
             * @enum {string}
             */
            type: "agent" | "task" | "workflow" | "tool";
        };
        /** @description A diagnostic event recorded in the native format of the runtime. */
        RuntimeEventRecordedPayload: {
            /** @description Event name within that runtime. */
            kind: string;
            /** @description Runtime that emitted the event. */
            runtime: string;
            /**
             * @description Identifies this payload as RUNTIME_EVENT_RECORDED.
             * @enum {string}
             */
            type: "RUNTIME_EVENT_RECORDED";
            /** @description Event data in the format defined by the runtime and kind. */
            value: unknown;
        };
        /** @description User, credential, automation or execution definition that directly started this run. */
        RunTrigger: {
            /**
             * Format: uuid
             * @description ID of the user who started the run.
             */
            id: string;
            /**
             * @description Selects the user trigger variant.
             * @enum {string}
             */
            type: "user";
        } | {
            /** @description ID of the API key that started the run. */
            id: string;
            /** @description Display name of the API key, revoked keys included; omitted when unknown. */
            name?: string;
            /**
             * @description Selects the api_key trigger variant.
             * @enum {string}
             */
            type: "api_key";
        } | {
            /** @description ID of the service account that started the run. */
            id: string;
            /**
             * @description Selects the service_account trigger variant.
             * @enum {string}
             */
            type: "service_account";
        } | {
            /** @description Identifier of the system component that started the run. */
            id: string;
            /**
             * @description Selects the system trigger variant.
             * @enum {string}
             */
            type: "system";
        } | {
            /**
             * Format: uuid
             * @description ID of the schedule that fired the run.
             */
            id: string;
            /**
             * @description Selects the schedule trigger variant.
             * @enum {string}
             */
            type: "schedule";
        } | {
            /** @description ID of the webhook that fired the run. */
            id: string;
            /**
             * @description Selects the webhook trigger variant.
             * @enum {string}
             */
            type: "webhook";
        } | {
            /** @description Definition ID of the parent agent that started the run. */
            id: string;
            /** @description ID of the parent agent tool call that started the run; omitted when unavailable. */
            tool_call_id?: string;
            /**
             * @description Selects the agent trigger variant.
             * @enum {string}
             */
            type: "agent";
        } | {
            /** @description Definition ID of the parent task that started the run. */
            id: string;
            /**
             * @description Selects the task trigger variant.
             * @enum {string}
             */
            type: "task";
        } | {
            /** @description Definition ID of the parent workflow that started the run. */
            id: string;
            /** @description ID of the parent workflow node that started the run; omitted when unavailable. */
            node_id?: string;
            /**
             * @description Selects the workflow trigger variant.
             * @enum {string}
             */
            type: "workflow";
        };
        /** @description The current durable wait, with only the fields required to satisfy that wait. */
        RunWait: {
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "manual_pause";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
        } | {
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "tool_result";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
            /** @description Tool call awaiting a result. */
            tool_call_id: string;
        } | {
            /** @description Integration awaiting connection. */
            integration: string;
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "integration_connected";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
        } | {
            /** @description Workflow nodes awaiting approval. */
            node_ids: string[];
            /** @description Each node's open Approval input request, keyed by node ID: answer it with POST /input-requests/{input_request_id}/responses, whose fields ask the node's answer, or decide on POST /runs/{run_id}/resume. Absent until the requests open. */
            node_input_request_ids?: {
                [key: string]: string;
            };
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "approval";
            /** @description The answer each node declared with a responseSchema asks for, keyed by node ID: the JSON Schema an approval's `data` must match, or null when the runtime did not report it (the runtime then checks the answer). A node without an entry takes no data. A denial takes none. Absent when the runtime reported none. */
            response_schemas?: {
                [key: string]: {
                    [key: string]: unknown;
                } | null;
            };
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
            /** @description Durable wait identifier. */
            wait_id: string;
        } | {
            /** @description Event required to resume. */
            name: string;
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "event";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
            /** @description Durable wait identifier. */
            wait_id: string;
        } | {
            /** @description Input requests awaiting responses. */
            input_request_ids: string[];
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "input_request";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
        } | {
            /** @description Child runs that must finish. */
            dependencies: {
                correlation: {
                    /** @description Tool call identifier. */
                    id: string;
                    /**
                     * @description Child invocation kind.
                     * @enum {string}
                     */
                    type: "tool_call";
                } | {
                    /** @description Workflow node identifier. */
                    id: string;
                    /**
                     * @description Child invocation kind.
                     * @enum {string}
                     */
                    type: "workflow_node";
                };
                /**
                 * Format: uuid
                 * @description Canonical UUID of the child run.
                 */
                run_id: string;
            }[];
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "child_run";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at?: string;
        } | {
            /**
             * @description Condition required to resume the run.
             * @enum {string}
             */
            reason: "timer";
            /**
             * Format: date-time
             * @description Scheduled automatic resume time.
             */
            resume_at: string;
        };
        /** @description Start a run using the target and configuration from a saved schedule. */
        ScheduleRunRequest: {
            labels?: components["schemas"]["RunLabels"];
            /**
             * Format: uuid
             * @description UUID of the project containing the execution definition or saved source.
             */
            project_id: string;
            /** @description Saved schedule supplying the target and execution configuration. */
            source: {
                /**
                 * Format: uuid
                 * @description UUID of the saved schedule in this project.
                 */
                id: string;
                /**
                 * @description Execute a saved schedule.
                 * @enum {string}
                 */
                type: "schedule";
            };
            /** @description Optional display title for the accepted run. */
            title?: string;
        };
        /** @description An incremental update to the public run state. */
        StateDeltaPayload: {
            /** @description Changes to apply to the current public state. */
            delta?: unknown;
            /**
             * @description Identifies this payload as STATE_DELTA.
             * @enum {string}
             */
            type: "STATE_DELTA";
        } & {
            /** @description Object to merge into the public state, or an ordered list of JSON Patch operations. */
            delta: {
                [key: string]: unknown;
            } | {
                /** @description Source JSON Pointer for a move or copy operation. */
                from?: string;
                /**
                 * @description JSON Patch operation to apply.
                 * @enum {string}
                 */
                op: "add" | "remove" | "replace" | "move" | "copy" | "test";
                /** @description JSON Pointer identifying the target in the public state. */
                path: string;
                /** @description Value to add, replace or compare in a test operation. */
                value?: unknown;
            }[];
            /**
             * @description Identifies this payload as STATE_DELTA.
             * @enum {string}
             */
            type: "STATE_DELTA";
        };
        /** @description A complete snapshot of the public run state. */
        StateSnapshotPayload: {
            /** @description Complete public state object, replacing the previous state. */
            snapshot: {
                [key: string]: unknown;
            };
            /**
             * @description Identifies this payload as STATE_SNAPSHOT.
             * @enum {string}
             */
            type: "STATE_SNAPSHOT";
        };
        /** @description A step or runtime turn ended. */
        StepFinishedPayload: {
            /** @description Runtime that reported the turn when the step represents a runtime turn. */
            runtime?: string;
            /** @description Final status reported for the step or turn. */
            status?: string;
            /** @description Identifier that pairs the start and finish of this step. */
            stepId?: string;
            /** @description Name of the step within the run. */
            stepName?: string;
            /**
             * @description Identifies this payload as STEP_FINISHED.
             * @enum {string}
             */
            type: "STEP_FINISHED";
        } & {
            /** @enum {string} */
            type: "STEP_FINISHED";
        };
        /** @description A step or runtime turn began. */
        StepStartedPayload: {
            /** @description Runtime that reported the turn when the step represents a runtime turn. */
            runtime?: string;
            /** @description Identifier that pairs the start and finish of this step. */
            stepId?: string;
            /** @description Name of the step within the run. */
            stepName?: string;
            /**
             * @description Identifies this payload as STEP_STARTED.
             * @enum {string}
             */
            type: "STEP_STARTED";
        } & {
            /** @enum {string} */
            type: "STEP_STARTED";
        };
        /** @description Confirms the stream is still open. Heartbeats are not stored in the run history. */
        StreamHeartbeatEmittedPayload: {
            /**
             * Format: int64
             * @description Last event cursor reached by the stream. Use it to resume after a disconnect.
             */
            lastEventId: number;
            /** @description Identifier of the run being streamed. */
            runId: string;
            /**
             * @description Identifies this payload as STREAM_HEARTBEAT_EMITTED.
             * @enum {string}
             */
            type: "STREAM_HEARTBEAT_EMITTED";
        };
        /** @description Final output for a successful run. */
        SucceedRunRequest: {
            /** @description Final JSON output. Use explicit null when there is no value. */
            output: unknown;
        };
        /** @description A CloudEvent with an Agent Events Protocol payload. Full schemas are included in x-agent-event-envelope-schema and x-agent-event-payload-schemas. */
        TargetRunEvent: {
            [key: string]: unknown;
        };
        /** @description One page of Agent Events Protocol CloudEvents for event_representation=run-events-v1. */
        TargetRunEventsResponse: {
            /** @description Matching CloudEvents in the requested order. */
            data: components["schemas"]["TargetRunEvent"][];
            /** @description When has_more is true, pass next_cursor as cursor with the same run, filters and order. */
            page_info: {
                has_more: boolean;
                next_cursor: string | null;
            };
        };
        TargetRunStreamFrame: {
            event: components["schemas"]["TargetRunEvent"];
            position: string | null;
        };
        /** @description Adds a fragment of text to a message. */
        TextMessageContentPayload: {
            /** @description Identifier of the text block within the message. */
            contentId?: string;
            /** @description Text to append to the block in stream order. */
            delta: string;
            /** @description Identifier of the message receiving the text. */
            messageId: string;
            /**
             * @description Identifies this payload as TEXT_MESSAGE_CONTENT.
             * @enum {string}
             */
            type: "TEXT_MESSAGE_CONTENT";
        } & {
            /** @description Identifier of the text block within the message. */
            contentId: string;
            /** @description Text to append to the block in stream order. */
            delta: string;
            /** @description Identifier of the message receiving the text. */
            messageId: string;
            /**
             * @description Identifies this payload as TEXT_MESSAGE_CONTENT.
             * @enum {string}
             */
            type: "TEXT_MESSAGE_CONTENT";
        };
        /** @description Ends a text block in a message. */
        TextMessageEndPayload: {
            /** @description Identifier of the text block within the message. */
            contentId?: string;
            /** @description Identifier of the message receiving the text. */
            messageId: string;
            /**
             * @description Identifies this payload as TEXT_MESSAGE_END.
             * @enum {string}
             */
            type: "TEXT_MESSAGE_END";
        } & {
            /** @description Identifier of the text block within the message. */
            contentId: string;
            /** @description Identifier of the message receiving the text. */
            messageId: string;
            /**
             * @description Identifies this payload as TEXT_MESSAGE_END.
             * @enum {string}
             */
            type: "TEXT_MESSAGE_END";
        };
        /** @description Begins a text block in a message. */
        TextMessageStartPayload: {
            /** @description Identifier of the text block within the message. */
            contentId: string;
            /** @description Identifier of the message receiving the text. */
            messageId: string;
            /** @description Role of the message author. */
            role?: string;
            /**
             * @description Identifies this payload as TEXT_MESSAGE_START.
             * @enum {string}
             */
            type: "TEXT_MESSAGE_START";
        };
        /** @description Input excludes cache reads/writes; output includes reasoning. Total is input + output + cache.read + cache.write. Null means unknown, never zero. */
        TokenUsage: {
            /** @description Input tokens read from and written to the provider cache, counted separately from input. */
            cache: {
                /**
                 * Format: int64
                 * @description Tokens read from the provider cache.
                 */
                read: number | null;
                /**
                 * Format: int64
                 * @description Tokens written to the provider cache.
                 */
                write: number | null;
            };
            /**
             * Format: int64
             * @description Input tokens excluding cache reads and writes.
             */
            input: number | null;
            /**
             * Format: int64
             * @description Output tokens including reasoning.
             */
            output: number | null;
            /**
             * Format: int64
             * @description Reasoning tokens included in output.
             */
            reasoning?: number | null;
            /**
             * Format: int64
             * @description Sum of input, output, cache-read and cache-write tokens.
             */
            total: number | null;
        };
        /** @description Adds a fragment to the arguments of a tool call. */
        ToolCallArgsPayload: {
            /** @description Text to append to the tool call arguments in stream order. */
            delta: string;
            /** @description Identifier of the tool call receiving the arguments. */
            toolCallId: string;
            /**
             * @description Identifies this payload as TOOL_CALL_ARGS.
             * @enum {string}
             */
            type: "TOOL_CALL_ARGS";
        };
        /** @description Carries a chunk of streamed tool call arguments. */
        ToolCallChunkPayload: {
            /** @description Text to append to the tool call arguments in stream order. */
            delta: string;
            /** @description Identifier of the tool call receiving the arguments. */
            toolCallId: string;
            /**
             * @description Identifies this payload as TOOL_CALL_CHUNK.
             * @enum {string}
             */
            type: "TOOL_CALL_CHUNK";
        };
        /** @description Ends the argument stream for a tool call. The tool result arrives separately. */
        ToolCallEndPayload: {
            /** @description Identifier of the tool call whose argument stream ended. */
            toolCallId: string;
            /**
             * @description Identifies this payload as TOOL_CALL_END.
             * @enum {string}
             */
            type: "TOOL_CALL_END";
        };
        /** @description The result returned by a tool call. */
        ToolCallResultPayload: {
            /** @description Output returned by the tool, in its native format. */
            content?: unknown;
            /** @description Whether the tool reported an error, or null if unknown. */
            isError: boolean | null;
            /** @description Identifier of the tool result message. */
            messageId?: string;
            /** @description Identifier of the assistant message that requested the tool call. */
            parentMessageId?: string;
            /**
             * @description Marks the message as a tool response.
             * @enum {string}
             */
            role?: "tool";
            /** @description Identifier that links the start, arguments, status and result of this tool call. */
            toolCallId: string;
            /**
             * @description Identifies this payload as TOOL_CALL_RESULT.
             * @enum {string}
             */
            type: "TOOL_CALL_RESULT";
        } & {
            /** @description Output returned by the tool, in its native format. */
            content?: unknown;
            input?: unknown;
            /** @description Whether the tool reported an error, or null if unknown. */
            isError: boolean | null;
            /** @description Identifier of the tool result message. */
            messageId?: string;
            /** @description Identifier of the assistant message that requested the tool call. */
            parentMessageId?: string;
            /**
             * @description Marks the message as a tool response.
             * @enum {string}
             */
            role?: "tool";
            /** @description Identifier that links the start, arguments, status and result of this tool call. */
            toolCallId: string;
            /**
             * @description Identifies this payload as TOOL_CALL_RESULT.
             * @enum {string}
             */
            type: "TOOL_CALL_RESULT";
        };
        /** @description Begins a tool call and identifies the requested tool. */
        ToolCallStartPayload: {
            /** @description Identifier of the assistant message that requested the tool call. */
            parentMessageId?: string;
            /**
             * @description True when the start was inferred from the result.
             * @enum {boolean}
             */
            startObservedFromResult?: true;
            /** @description Identifier that links the start, arguments, status and result of this tool call. */
            toolCallId: string;
            /** @description Name of the tool being called. */
            toolCallName: string;
            /**
             * @description Identifies this payload as TOOL_CALL_START.
             * @enum {string}
             */
            type: "TOOL_CALL_START";
        } & {
            /**
             * @description True when the start was inferred from the result.
             * @enum {boolean}
             */
            startObservedFromResult?: true;
            /** @description Identifier that links the start, arguments, status and result of this tool call. */
            toolCallId: string;
            /** @description Name of the tool being called. */
            toolCallName: string;
            /**
             * @description Identifies this payload as TOOL_CALL_START.
             * @enum {string}
             */
            type: "TOOL_CALL_START";
        };
        /** @description The runtime reported a change in the state of a tool call. */
        ToolCallStatusChangedPayload: {
            /** @description New state of the call, such as in_progress or completed. */
            status: string;
            /** @description Identifier that links the start, arguments, status and result of this tool call. */
            toolCallId: string;
            /** @description Name of the tool, or null if unknown. */
            toolCallName: string | null;
            /**
             * @description Identifies this payload as TOOL_CALL_STATUS_CHANGED.
             * @enum {string}
             */
            type: "TOOL_CALL_STATUS_CHANGED";
        };
        /** @description A historical response without authoritative submitting-credential provenance. The server never infers or looks up a replacement actor. */
        UnavailableActor: {
            /** @description Actor ID stored with the response. It is not promoted to an authenticated actor. */
            legacy_id?: string;
            /**
             * @description Role tag stored with the response. It is not an authenticated actor type.
             * @enum {string}
             */
            legacy_role?: "human" | "agent" | "integration" | "system" | "user" | "api_key" | "service_account";
            /**
             * @description `not_recorded`: the server never stored the submitting credential. `identity_removed`: the recorded identity was later revoked or deleted.
             * @enum {string}
             */
            reason: "not_recorded" | "identity_removed";
            /**
             * @description Marks a response whose submitter cannot be identified. The `reason` field explains why.
             * @enum {string}
             */
            type: "unavailable";
        };
        /** @description Your own inbox marks on the request. Other people never see them. */
        UpdateInputRequestRequest: {
            /** @description Archive (true) or unarchive (false) the request for you. */
            archived?: boolean;
            /** @description Mark the request read (true) or unread (false) for you. */
            read?: boolean;
        };
        /** @description Update the run title or labels. */
        UpdateRunRequest: {
            labels?: components["schemas"]["RunLabels"];
            /** @description Replace the display title; null clears it. */
            title?: string | null;
        };
        /** @description A web source cited in the assistant output. */
        UrlCitedPayload: {
            /** @description Identifier of the source cited in the assistant output. */
            sourceId: string;
            /** @description Display title of the cited resource. */
            title?: string;
            /**
             * @description Identifies this payload as URL_CITED.
             * @enum {string}
             */
            type: "URL_CITED";
            /** @description Address of the cited resource. */
            url: string;
        };
        /** @description Shared usage shape for a run, descendant aggregate, or evaluation; capture_status describes token capture coverage. Cost can remain unavailable independently. */
        Usage: {
            /**
             * @description Token capture coverage.
             * @enum {string}
             */
            capture_status: "complete" | "partial" | "missing";
            cost: components["schemas"]["Cost"];
            /**
             * @description Recorded model funding; omitted when any call has unknown funding.
             * @enum {string}
             */
            funding?: "managed" | "customer" | "mixed";
            /**
             * Format: int64
             * @description Billed provider call count.
             */
            model_calls?: number | null;
            tokens: components["schemas"]["TokenUsage"];
        };
        VersionedRun: {
            /** @description Files produced by the run. */
            artifacts?: components["schemas"]["RunArtifact"][];
            /**
             * Format: uuid
             * @description Batch containing the run.
             */
            batch_id?: string;
            /** @description Definition-specific execution configuration. */
            config?: {
                [key: string]: unknown;
            };
            /**
             * @description Present and true when the credential may read this run as metadata and usage only: input and output are null, and title, labels, config, logs, failure details, artifacts, schemas, metadata and conversation references are omitted. Absent on a complete run.
             * @enum {boolean}
             */
            content_redacted?: true;
            /** @description Pending control requests and the current wait. */
            control?: {
                cancellation?: components["schemas"]["RunCancellation"];
                pause?: components["schemas"]["RunPause"];
                waiting?: components["schemas"]["RunWait"];
            };
            /**
             * Format: uuid
             * @description Conversation containing the run.
             */
            conversation_id?: string;
            /**
             * Format: date-time
             * @description When the run was accepted.
             */
            created_at: string;
            /** @description Counts and usage across all descendant runs, excluding this run. */
            descendants?: {
                /**
                 * Format: int64
                 * @description Descendants that are pending, running or waiting.
                 */
                active: number;
                /** @description Whether any descendant has failed. */
                has_failures: boolean;
                /**
                 * Format: int64
                 * @description Total descendants at every depth.
                 */
                total: number;
                /** @description Aggregate usage of every descendant, excluding this run. */
                usage?: components["schemas"]["Usage"];
            };
            /** @description Failure details, present only when the run failed. */
            error?: components["schemas"]["RunFailure"];
            /** @description Version of caller-editable run metadata. */
            etag: string;
            /** @description Resolved execution settings and diagnostics. */
            execution?: {
                /**
                 * Format: int64
                 * @description Current or last execution attempt, starting at 1; absent before execution.
                 */
                attempt?: number;
                /**
                 * Format: int64
                 * @description Elapsed time from first start to finish, including waits and retries; null when not finished.
                 */
                duration_ms?: number | null;
                /** @description Runtime process exit code, or null when no exit code was recorded. */
                exit_code?: number | null;
                /**
                 * Format: uuid
                 * @description Current or final execution assignment identity; absent before assignment or when unavailable.
                 */
                id?: string;
                /** @description Captured runtime text logs, when available. */
                logs?: string;
                /**
                 * Format: int64
                 * @description Maximum retries after the first attempt; only retryable failures are retried.
                 */
                retry_limit?: number;
                /** @description Resolved logical runtime selection; main_branch identifies the selected main-branch deployment, not a worker process. */
                runtime?: components["schemas"]["RunRuntime"];
                /** @description Actual process attribution; additive compatibility bridge while runtime retains logical selection. */
                runtime_instance?: {
                    /**
                     * Format: uuid
                     * @description Actual executing process identity.
                     */
                    id: string;
                    /** @enum {string} */
                    mode: "service" | "worker";
                    /** @description Process name captured for this execution. */
                    name?: string;
                };
                /** @description Recorded execution start mode, when available. */
                start_mode?: string;
                /**
                 * Format: int64
                 * @description Deadline for the whole run in seconds, measured from its first start and including retries.
                 */
                timeout_seconds?: number;
                /**
                 * Format: int64
                 * @description Recorded failed tool invocations during this run.
                 */
                tool_error_count?: number;
                /** @description Agent worker that claimed and executed the run; present only on worker-executed runs. */
                worker?: {
                    /**
                     * Format: date-time
                     * @description When the worker claimed the run.
                     */
                    claimed_at: string;
                    /**
                     * Format: uuid
                     * @description Agent worker ID.
                     */
                    id: string;
                    /** @description Agent implementation the worker runs, such as codex; omitted when the worker is gone. */
                    implementation_kind?: string;
                    /** @description Worker display name, omitted when the worker registered without one. */
                    name?: string;
                    /** @description Key the worker registered under, unique per project and kind; omitted when the worker is gone. */
                    worker_key?: string;
                };
            };
            /**
             * Format: date-time
             * @description When the run completed, failed or was cancelled.
             */
            finished_at?: string;
            /**
             * Format: uuid
             * @description Unique run UUID.
             */
            id: string;
            /** @description Business input supplied when the run was created. */
            input: unknown;
            input_message?: components["schemas"]["RunMessageReference"];
            /**
             * Format: uuid
             * @description Conversation message that supplied the input.
             */
            input_message_id?: string;
            /** @description Labels used to organize runs. */
            labels?: components["schemas"]["RunLabels"];
            /** @description Additional resource metadata. */
            metadata?: {
                [key: string]: unknown;
            };
            /** @description Final business output; null until successful finalization. */
            output: unknown;
            /** @description Conversation message containing the result and when it was stored; null when there is none. */
            output_message?: components["schemas"]["RunMessageReference"];
            /**
             * Format: uuid
             * @description Conversation message containing the result.
             */
            output_message_id?: string;
            /**
             * Format: uuid
             * @description Immediate parent run ID, present on child runs.
             */
            parent_run_id?: string;
            /**
             * Format: uuid
             * @description Project containing the run.
             */
            project_id: string;
            /**
             * Format: uuid
             * @description Top-level ancestor run ID, present on child runs.
             */
            root_run_id?: string;
            /** @description Public run ID that run events (metadata.run_id) and runtime tools name. Equals id for runs the server names; older runs keep their run_ ID. */
            run_id: string;
            /**
             * Format: date-time
             * @description When the runtime finished, or when the executor received its terminal event if unstamped. Subtract from finished_at to measure completion delay. Omitted when unknown.
             */
            runtime_completed_at?: string;
            /** @description Pinned schemas for business input and output; null means no declared schema. */
            schemas?: {
                input: {
                    /** @description JSON Schema captured for this run; object schemas and boolean schemas are supported. */
                    schema: boolean | {
                        [key: string]: unknown;
                    };
                    /** @description SHA-256 digest of the pinned schema. */
                    sha256: string;
                } | null;
                output: {
                    /** @description JSON Schema captured for this run; object schemas and boolean schemas are supported. */
                    schema: boolean | {
                        [key: string]: unknown;
                    };
                    /** @description SHA-256 digest of the pinned schema. */
                    sha256: string;
                } | null;
            };
            /**
             * Format: date-time
             * @description When the first execution attempt started, omitted before execution.
             */
            started_at?: string;
            /**
             * @description Current execution state.
             * @enum {string}
             */
            status: "pending" | "running" | "waiting" | "completed" | "failed" | "cancelled";
            /** @description Execution definition; its ID may be null only on historical runs. */
            target: components["schemas"]["HistoricalRunTarget"];
            /** @description Orchestration task ID, distinct from the execution definition. */
            task_id?: string;
            /** @description Display title, omitted when unset. */
            title?: string;
            /** @description How execution was initiated. */
            trigger?: components["schemas"]["RunTrigger"];
            /**
             * Format: date-time
             * @description When the run record itself last changed. Usage changes do not advance it; read usage from the usage fields of the run.
             */
            updated_at: string;
            /** @description Usage when available; unknown measurements are null. */
            usage?: components["schemas"]["Usage"];
        };
        /** @description Start a run from a saved webhook using `input` as the event payload. */
        WebhookRunRequest: {
            /** @description A JSON value. */
            input: unknown;
            /** @description Key-value labels for organizing the new run. */
            labels?: components["schemas"]["RunLabels"];
            /**
             * Format: uuid
             * @description ID of the project that owns the saved webhook.
             */
            project_id: string;
            /** @description Saved webhook to execute. */
            source: {
                /** @description Saved webhook identifier. */
                id: string;
                /**
                 * @description Saved source kind.
                 * @enum {string}
                 */
                type: "webhook";
            };
            /** @description Display title for the new run. */
            title?: string;
        };
    };
    responses: never;
    parameters: {
        /** @description Opaque cursor pointing at the next page. Omit it to read the first page. */
        PaginationCursor: components["schemas"]["PaginationCursor"];
        /** @description Project slug, UUID, or domain that identifies the project. */
        ProjectReference: components["schemas"]["ProjectReference"];
    };
    requestBodies: never;
    headers: never;
    pathItems: never;
}
export type $defs = Record<string, never>;
export interface operations {
    getAccountRunAnalytics: {
        parameters: {
            query?: {
                /** @description Account to report; omitted, use the authorized context account or caller default. Requires account.billing.read. */
                account_id?: string;
                /** @description Optional agent ID that narrows the runs and model counts to one agent of the selected project, as `GET /projects/{project_reference}/runs?target_type=agent&target_id=` lists them. Requires `project_reference`; omitted, every agent's activity is counted. */
                agent_id?: string;
                /** @description Compare preceding calendar months for whole-month custom ranges, local days for whole-day ranges and presets, or equal elapsed duration otherwise. */
                compare?: "previous_period";
                /** @description Inclusive start. Supply both from and to; these bounds take precedence over preset. */
                from?: string;
                /** @description UTC hours, or local calendar days, Monday-based weeks and months. */
                granularity?: "hour" | "day" | "week" | "month";
                /** @description Grouping dimensions supported by this operation. Repeat the parameter or use a comma-separated list. */
                group_by?: ("project" | "model" | "api_key" | "member")[];
                /** @description Project label filters as key or key=value, repeated or comma-separated. */
                label?: string[] | null;
                /** @description Whole local days, defaulting to 30d. Explicit from/to bounds take precedence over preset, including SDK-supplied defaults. */
                preset?: "7d" | "30d" | "90d";
                /** @description Optional project UUID or slug to scope analytics to a single project. */
                project_reference?: string;
                timezone?: string;
                /** @description Exclusive end, no later than the end of today in timezone. */
                to?: string;
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Account run analytics statistics. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RunAnalytics"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Server error. */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    listAccountInputRequests: {
        parameters: {
            query?: {
                /** @description true lists only requests you have archived; false leaves them out. */
                archived?: "true" | "false";
                /** @description Filter by whether you can currently answer. Follow next cursors when a bounded scan returns a partial page. */
                can_respond?: "true" | "false";
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: components["schemas"]["PaginationCursor"];
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description `own_chats` lists only requests raised in your own chats with the account’s shared agents. */
                origin?: "own_chats";
                /** @description true lists only requests you have read; false only unread ones. */
                read?: "true" | "false";
                /** @description Who the request asks to answer: human, agent or system. Several values are comma-separated (agent,system) or a repeated parameter, and match any of them. */
                requested_responder_type?: string;
                /** @description Column to order the requests by: created_at (their date), status, requested_by_name (the asking agent, requested_by.name), requested_for_name (whom it asks for, requested_for.name) or title (the subject). Names and titles ignore case; a request with no name recorded orders as an empty one. Ties break by id ascending, except created_at desc preserves legacy id descending. Defaults to created_at. */
                sort_by?: "created_at" | "status" | "requested_by_name" | "requested_for_name" | "title";
                /** @description Sort direction: asc or desc. Ties break by id ascending, except created_at desc preserves legacy id descending. Defaults to desc, the newest requests first. */
                sort_order?: "asc" | "desc";
                /** @description Lifecycle statuses to include: open, submitted, cancelled or expired. Several values are comma-separated (open,expired) or a repeated parameter, and match any of them. */
                status?: string;
            };
            header?: never;
            path: {
                /**
                 * @description Account whose projects to list input requests from.
                 * @example 5f0c6d1e-2b3a-4c5d-8e9f-0a1b2c3d4e5f
                 */
                account_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Input request page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListInputRequestsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listConversationChildRuns: {
        parameters: {
            query?: {
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: components["schemas"]["PaginationCursor"];
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Filter by tool_call_id. */
                tool_call_id?: string;
            };
            header?: never;
            path: {
                /**
                 * @description UUID of the conversation to list results for.
                 * @example 00000000-0000-4000-8000-000000000001
                 */
                conversation_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listConversationInputRequests: {
        parameters: {
            query?: {
                /** @description Filter by whether you can currently answer. Follow next cursors when a bounded scan returns a partial page. */
                can_respond?: "true" | "false";
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: components["schemas"]["PaginationCursor"];
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Limit input requests to this run UUID within the conversation. */
                run_id?: string;
                /** @description Lifecycle statuses to include: open, submitted, cancelled or expired. Several values are comma-separated (open,expired) or a repeated parameter, and match any of them. */
                status?: string;
            };
            header?: never;
            path: {
                /**
                 * @description UUID of the conversation to list results for.
                 * @example 00000000-0000-4000-8000-000000000001
                 */
                conversation_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Input request page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListInputRequestsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listConversationRuns: {
        parameters: {
            query?: {
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: components["schemas"]["PaginationCursor"];
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Filter by status. Repeat the query parameter for multiple values; comma-separated values remain a compatibility alias. Values within this filter use OR; different filters use AND. */
                status?: string[];
            };
            header?: never;
            path: {
                /**
                 * @description UUID of the conversation to list results for.
                 * @example 00000000-0000-4000-8000-000000000001
                 */
                conversation_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    getCanonicalEvent: {
        parameters: {
            query: {
                /** @description Exact Agent Events Protocol source. Run sources use durable row ids. Model-call UUID ids read usage evidence; durable row ids read captured input for authorized human run editors. */
                source: string;
            };
            header?: never;
            path: {
                /** @example 1 */
                event_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Canonical target event detail */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["TargetRunEvent"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    getInputRequest: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @example 00000000-0000-4000-8000-000000000001 */
                input_request_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Input request */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InputRequest"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    updateInputRequest: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /** @example 00000000-0000-4000-8000-000000000001 */
                input_request_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["UpdateInputRequestRequest"];
            };
        };
        responses: {
            /** @description Input request with your marks */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InputRequest"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    cancelInputRequest: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path: {
                /** @example 00000000-0000-4000-8000-000000000001 */
                input_request_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Cancelled input request */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InputRequest"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Only an open input request can be cancelled; an already resolved request returns 409 unless this is an identical idempotent replay. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    createInputResponse: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path: {
                /** @example 00000000-0000-4000-8000-000000000001 */
                input_request_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["RespondToInputRequestRequest"];
            };
        };
        responses: {
            /** @description InputRequest */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InputRequest"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose. `input-request-not-yours`: the question was asked of another person in their chat, and only they can answer it. */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description The input request was already resolved differently (submission, cancellation and expiry compete atomically). A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    listEvalRuns: {
        parameters: {
            query?: {
                /** @description Opaque `page_info.next` cursor. Reuse it with the same filters, sort order and descendant scope. */
                cursor?: string;
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                sort_by?: "created_at" | "status";
                sort_order?: "asc" | "desc";
            };
            header?: never;
            path: {
                /** @example eval_example */
                eval_id: string;
                /**
                 * @description Project slug, UUID, or domain that identifies the project.
                 * @example example
                 */
                project_reference: components["schemas"]["ProjectReference"];
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listProjectInputRequests: {
        parameters: {
            query?: {
                /** @description true lists only requests you have archived; false leaves them out. */
                archived?: "true" | "false";
                /** @description Filter by whether you can currently answer. Follow next cursors when a bounded scan returns a partial page. */
                can_respond?: "true" | "false";
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: components["schemas"]["PaginationCursor"];
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description true lists only requests you have read; false only unread ones. */
                read?: "true" | "false";
                /** @description Who the request asks to answer: human, agent or system. Several values are comma-separated (agent,system) or a repeated parameter, and match any of them. */
                requested_responder_type?: string;
                /** @description Column to order the requests by: created_at (their date), status, requested_by_name (the asking agent, requested_by.name), requested_for_name (whom it asks for, requested_for.name) or title (the subject). Names and titles ignore case; a request with no name recorded orders as an empty one. Ties break by id ascending, except created_at desc preserves legacy id descending. Defaults to created_at. */
                sort_by?: "created_at" | "status" | "requested_by_name" | "requested_for_name" | "title";
                /** @description Sort direction: asc or desc. Ties break by id ascending, except created_at desc preserves legacy id descending. Defaults to desc, the newest requests first. */
                sort_order?: "asc" | "desc";
                /** @description Lifecycle statuses to include: open, submitted, cancelled or expired. Several values are comma-separated (open,expired) or a repeated parameter, and match any of them. */
                status?: string;
            };
            header?: never;
            path: {
                /** @example example */
                project_reference: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Input request page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListInputRequestsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listProjectRuns: {
        parameters: {
            query?: {
                /** @description Include runs created at or after this ISO 8601 timestamp (up to six fractional digits). */
                created_after?: string;
                /** @description Include runs created strictly before this ISO 8601 timestamp (up to six fractional digits). */
                created_before?: string;
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: string;
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Parent run UUID. Returns only its direct children. Omit `root_only` or set it to false. */
                parent_run_id?: string;
                root_only?: "true" | "false";
                /** @description Literal case-insensitive substring of the run UUID, public run ID, visible title, target ID or target name. */
                search?: string;
                /** @description Field used to order runs: created_at, status or duration. Defaults to created_at. */
                sort_by?: "created_at" | "status" | "duration";
                /** @description Sort direction: asc or desc. Defaults to desc. */
                sort_order?: "asc" | "desc";
                /** @description Filter by status. Repeat the query parameter for multiple values; comma-separated values remain a compatibility alias. Values within this filter use OR; different filters use AND. */
                status?: string[];
                /** @description Filter by execution definition ID. */
                target_id?: string[];
                /** @description Filter by execution definition type. */
                target_type?: ("agent" | "task" | "workflow" | "eval")[];
                /** @description Filter by the persisted orchestration task identity in task_id; this is distinct from the execution definition target. */
                task_id?: string;
                /** @description Filter by trigger_id. */
                trigger_id?: string;
                /** @description Filter by trigger_type. */
                trigger_type?: ("user" | "api_key" | "service_account" | "system" | "schedule" | "webhook" | "agent" | "task" | "workflow")[];
            };
            header?: never;
            path: {
                /** @example example */
                project_reference: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listProjectWebhookRuns: {
        parameters: {
            query?: {
                /** @description Opaque `page_info.next` cursor. Reuse it with the same filters, sort order and descendant scope. */
                cursor?: string;
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                sort_order?: "asc" | "desc";
            };
            header?: never;
            path: {
                /** @example example */
                project_reference: string;
                /** @example 00000000-0000-4000-8000-000000000001 */
                webhook_definition_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRuns: {
        parameters: {
            query?: {
                /** @description Restrict accessible runs to this account's projects; filters intersect and never grant access. */
                account_id?: string;
                /** @description Restrict accessible runs to this conversation; filters intersect and never grant access. */
                conversation_id?: string;
                /** @description Include runs created at or after this ISO 8601 timestamp (up to six fractional digits). */
                created_after?: string;
                /** @description Include runs created strictly before this ISO 8601 timestamp (up to six fractional digits). */
                created_before?: string;
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: string;
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Parent run UUID. Returns only its direct children. Omit `root_only` or set it to false. */
                parent_run_id?: string;
                /** @description Restrict accessible runs to this project; filters intersect and never grant access, and a runtime bound to a schedule sends its own project_id with trigger_type schedule and its trigger_id. */
                project_id?: string;
                root_only?: "true" | "false";
                /** @description Literal case-insensitive substring of the run UUID, public run ID, visible title, target ID or target name. */
                search?: string;
                /** @description Field used to order runs: created_at, status or duration. Defaults to created_at. */
                sort_by?: "created_at" | "status" | "duration";
                /** @description Sort direction: asc or desc. Defaults to desc. */
                sort_order?: "asc" | "desc";
                /** @description Filter by status. Repeat the query parameter for multiple values; comma-separated values remain a compatibility alias. Values within this filter use OR; different filters use AND. */
                status?: string[];
                /** @description Filter by execution definition ID. */
                target_id?: string[];
                /** @description Filter by execution definition type. */
                target_type?: ("agent" | "task" | "workflow" | "eval")[];
                /** @description Filter by the persisted orchestration task identity in task_id; this is distinct from the execution definition target. */
                task_id?: string;
                /** @description Filter by trigger_id. */
                trigger_id?: string;
                /** @description Filter by trigger_type. */
                trigger_type?: ("user" | "api_key" | "service_account" | "system" | "schedule" | "webhook" | "agent" | "task" | "workflow")[];
            };
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    createRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path?: never;
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CreateRunRequest"];
            };
        };
        responses: {
            /** @description CreatedRun */
            202: {
                headers: {
                    /** @description Canonical run URL for status polling. */
                    Location?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["CreateRunResult"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Tool input does not match the declared schema or the selected runtime cannot admit a tool run */
            422: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 422;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    getRun: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Run UUID, or any public run id (run_… or an older id) as legacy run reads, run events and usage records carry it. The response id is the run UUID that every other run operation takes.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run detail */
            200: {
                headers: {
                    /** @description Opaque version for conditional metadata updates. */
                    ETag?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    deleteRun: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run, its events, and owned input requests deleted; referenced artifact files are retained. */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["OkResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    updateRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description ETag from the latest run detail; prevents overwriting concurrent metadata changes.
                 * @example "run-version-1"
                 */
                "If-Match": string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["UpdateRunRequest"];
            };
        };
        responses: {
            /** @description Updated run */
            200: {
                headers: {
                    /** @description Opaque version for conditional metadata updates. */
                    ETag?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Run metadata changed since the supplied ETag */
            412: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 412;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description If-Match header required */
            428: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 428;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    cancelRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRunChildRuns: {
        parameters: {
            query?: {
                /** @description Opaque `page_info.next` cursor. Reuse it with the same filters, sort order and descendant scope. */
                cursor?: string;
                /** @description Maximum number of results to return. */
                limit?: number;
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    appendEmbeddingContexts: {
        parameters: {
            query?: never;
            header?: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key"?: string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    events: {
                        elapsedMs?: number;
                        embedding: {
                            body: string;
                            model: string;
                            /** @enum {string} */
                            operation: "embedContent" | "embeddings";
                            /** @enum {string} */
                            provider: "google" | "openai";
                            requestSha256: string;
                        };
                        emittedAt?: number;
                        /** @enum {string} */
                        kind: "embedding";
                        model: {
                            id: string;
                            /** @enum {string} */
                            modelProvider: "google" | "openai";
                        };
                        /** Format: uuid */
                        modelCallId: string;
                        /** @enum {string} */
                        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
                    }[];
                    expected_previous_event_id: number;
                    /** @description Last agent event sequence number the writer has seen. Omit for project runs. */
                    expected_previous_external_event_sequence?: number | null;
                    /**
                     * @description Defaults to agent for agent runs. Omit for project runs. This operation rejects publish_only, which is reserved for conversation-scoped writes.
                     * @enum {string}
                     */
                    external_sequence_scope?: "agent" | "publish_only";
                    /** @description Managed agent recovery snapshot and pending message IDs. The snapshot_event_index identifies the snapshot event in this batch. */
                    recovery_checkpoint?: {
                        pending_model_turn_message_ids: string[];
                        snapshot: {
                            [key: string]: unknown;
                        };
                        snapshot_event_index: number;
                    };
                    /** @description Execution and step observations linked to events by zero-based event_index. */
                    runtime_observations?: {
                        observations: ({
                            event_index: number;
                            /** @enum {string} */
                            kind: "execution_entry";
                            /** Format: uuid */
                            occurrence_id: string;
                        } | {
                            event_index: number;
                            /** @enum {string} */
                            kind: "step_started";
                            /** Format: uuid */
                            step_id: string;
                        } | {
                            event_index: number;
                            /** @enum {string} */
                            kind: "step_ended";
                            /** Format: uuid */
                            step_id: string;
                        } | {
                            event_index: number;
                            /** @enum {string} */
                            kind: "step_message";
                            /** Format: uuid */
                            message_span_id: string;
                            /** Format: uuid */
                            step_id: string;
                        })[];
                        /** @enum {number} */
                        version: 1;
                    };
                    /** @description Tool call occurrences to admit. Each event_index points to the corresponding start event in the zero-based events array. */
                    tool_call_starts?: {
                        event_index: number;
                        /** Format: uuid */
                        occurrence_id: string;
                    }[];
                };
            };
        };
        responses: {
            /** @description Durable native embedding context occurrences */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** @description Numeric IDs of accepted events in request order, including events matched on replay. */
                        acknowledged_event_ids?: number[];
                        /** @description Number of events newly stored. A fully replayed batch can return zero. */
                        appended_count: number;
                        /** @description Numeric event cursor after the append. Use it as expected_previous_event_id for the next batch. */
                        latest_event_id: number;
                        /** @description Latest position in the agent event sequence after the append. */
                        latest_external_event_sequence?: number;
                        model_call_captures: {
                            event_id: string;
                            /** @enum {string} */
                            kind: "embedding";
                            /** Format: uuid */
                            model_call_id: string;
                            /** Format: uuid */
                            project_id: string;
                            request_sha256: string;
                            /** Format: uuid */
                            run_id: string;
                        }[];
                        /** @description Numeric IDs of the snapshot and checkpoint events and the external sequence number of the snapshot. */
                        recovery_checkpoint?: {
                            checkpoint_event_id: number;
                            snapshot_event_id: number;
                            snapshot_external_sequence: number;
                        };
                        /**
                         * Format: uuid
                         * @description ID of the run that received the events.
                         */
                        run_id: string;
                        /** @description Receipts linking each admitted tool call occurrence to its start and admission events. */
                        tool_call_admissions?: {
                            admission_event_id: string;
                            /** Format: uuid */
                            occurrence_id: string;
                            /** Format: uuid */
                            project_id: string;
                            public_tool_call_id: string;
                            /** Format: uuid */
                            run_id: string;
                            start_event_id: string;
                            tool_call_id: string;
                        }[];
                    };
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    "X-Run-Latest-Event-Id": number;
                    "X-Run-Latest-External-Sequence": number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    getEmbeddingContext: {
        parameters: {
            query: {
                /** @description UUID of the model call that recorded the embedding context. */
                model_call_id: string;
                /** @description UUID of the project that owns the captured embedding context. */
                project_id: string;
            };
            header?: never;
            path: {
                /** @description Exact decimal ID of the event that captured the embedding context. */
                event_id: string;
                /** @description UUID of the run that recorded the embedding context. */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One exact authoritative embedding capture */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        event_id: string;
                        /** Format: uuid */
                        model_call_id: string;
                        payload: {
                            elapsedMs?: number;
                            embedding: {
                                body: string;
                                model: string;
                                /** @enum {string} */
                                operation: "embedContent" | "embeddings";
                                /** @enum {string} */
                                provider: "google" | "openai";
                                requestSha256: string;
                            };
                            emittedAt?: number;
                            /** @enum {string} */
                            kind: "embedding";
                            model: {
                                id: string;
                                /** @enum {string} */
                                modelProvider: "google" | "openai";
                            };
                            /** Format: uuid */
                            modelCallId: string;
                            /** @enum {string} */
                            type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
                        };
                        /** Format: uuid */
                        project_id: string;
                        /** Format: date-time */
                        recorded_at: string;
                        /** Format: uuid */
                        run_id: string;
                    };
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    appendExactEmbeddingContexts: {
        parameters: {
            query?: never;
            header?: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key"?: string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": {
                    events: {
                        elapsedMs?: number;
                        embedding: {
                            body: string;
                            model: string;
                            /** @enum {string} */
                            operation: "embedContent" | "embeddings";
                            /** @enum {string} */
                            provider: "google" | "openai";
                            requestSha256: string;
                        };
                        emittedAt?: number;
                        /** @enum {string} */
                        kind: "embedding";
                        model: {
                            id: string;
                            /** @enum {string} */
                            modelProvider: "google" | "openai";
                        };
                        /** Format: uuid */
                        modelCallId: string;
                        /** @enum {string} */
                        type: "AGENT_RUN_MODEL_CALL_CONTEXT_RECORDED";
                    }[];
                    expected_previous_event_id: string;
                    /** @description Last agent event sequence number the writer has seen. Omit for project runs. */
                    expected_previous_external_event_sequence?: number | null;
                    /**
                     * @description Defaults to agent for agent runs. Omit for project runs. This operation rejects publish_only, which is reserved for conversation-scoped writes.
                     * @enum {string}
                     */
                    external_sequence_scope?: "agent" | "publish_only";
                    /** @description Managed agent recovery snapshot and pending message IDs. The snapshot_event_index identifies the snapshot event in this batch. */
                    recovery_checkpoint?: {
                        pending_model_turn_message_ids: string[];
                        snapshot: {
                            [key: string]: unknown;
                        };
                        snapshot_event_index: number;
                    };
                    /** @description Execution and step observations linked to events by zero-based event_index. */
                    runtime_observations?: {
                        observations: ({
                            event_index: number;
                            /** @enum {string} */
                            kind: "execution_entry";
                            /** Format: uuid */
                            occurrence_id: string;
                        } | {
                            event_index: number;
                            /** @enum {string} */
                            kind: "step_started";
                            /** Format: uuid */
                            step_id: string;
                        } | {
                            event_index: number;
                            /** @enum {string} */
                            kind: "step_ended";
                            /** Format: uuid */
                            step_id: string;
                        } | {
                            event_index: number;
                            /** @enum {string} */
                            kind: "step_message";
                            /** Format: uuid */
                            message_span_id: string;
                            /** Format: uuid */
                            step_id: string;
                        })[];
                        /** @enum {number} */
                        version: 1;
                    };
                    /** @description Tool call occurrences to admit. Each event_index points to the corresponding start event in the zero-based events array. */
                    tool_call_starts?: {
                        event_index: number;
                        /** Format: uuid */
                        occurrence_id: string;
                    }[];
                };
            };
        };
        responses: {
            /** @description Durable native embedding context occurrences */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": {
                        /** @description Exact decimal string IDs of accepted events in request order, including events matched on replay. */
                        acknowledged_event_ids?: string[];
                        /** @description Number of events newly stored. A fully replayed batch can return zero. */
                        appended_count: number;
                        /** @description Exact event cursor after the append. Pass this decimal string unchanged as expected_previous_event_id for the next batch. */
                        latest_event_id: string;
                        /** @description Latest position in the agent event sequence after the append. */
                        latest_external_event_sequence?: number;
                        model_call_captures: {
                            event_id: string;
                            /** @enum {string} */
                            kind: "embedding";
                            /** Format: uuid */
                            model_call_id: string;
                            /** Format: uuid */
                            project_id: string;
                            request_sha256: string;
                            /** Format: uuid */
                            run_id: string;
                        }[];
                        /** @description Decimal string IDs of the snapshot and checkpoint events and the numeric external sequence of the snapshot. */
                        recovery_checkpoint?: {
                            checkpoint_event_id: string;
                            snapshot_event_id: string;
                            snapshot_external_sequence: number;
                        };
                        /**
                         * Format: uuid
                         * @description ID of the run that received the events.
                         */
                        run_id: string;
                        /** @description Receipts linking each admitted tool call occurrence to its start and admission events. */
                        tool_call_admissions?: {
                            admission_event_id: string;
                            /** Format: uuid */
                            occurrence_id: string;
                            /** Format: uuid */
                            project_id: string;
                            public_tool_call_id: string;
                            /** Format: uuid */
                            run_id: string;
                            start_event_id: string;
                            tool_call_id: string;
                        }[];
                    };
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    /** @description Latest persisted event identity as exact decimal text. */
                    "X-Run-Latest-Event-Id": string;
                    /** @description Latest external event sequence. */
                    "X-Run-Latest-External-Sequence": number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    createRunEventToken: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Scoped event token created */
            201: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RunEventToken"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRunEvents: {
        parameters: {
            query?: {
                after_event_id?: number | null;
                /** @description Opaque `page_info.next` cursor. Reuse it with the same filters, sort order and descendant scope. */
                cursor?: string;
                end?: string;
                /** @description Filter by event class: `fact` for state changes or `delta` for streaming fragments. If omitted, returns both. */
                event_class?: "fact" | "delta";
                event_representation?: "run-events-v1";
                /** @description Filter by event_type. Repeat the query parameter for multiple values; comma-separated values remain a compatibility alias. Values within this filter use OR; different filters use AND. */
                event_type?: string[];
                include_descendants?: "true" | "false";
                is_error?: "true" | "false";
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Top-level payload keys to leave out of every returned event, for example `content,delta,messages,tools`. Repeat the parameter or separate keys with commas (at most 32; `type` cannot be omitted). Filters, including `search` and `is_error`, still match the full payload. Each event that lost a key lists it in `omitted_fields`. Only supported on the default representation. */
                omit_payload_fields?: string[];
                search?: string;
                sort_order?: "asc" | "desc";
                span_id?: string;
                start?: string;
                turn_id?: string;
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID, or the public run id (run_…) that run lists and getRun carry as run_id. Event reads resolve it as getRun does.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run events */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunEventsResponse"] | components["schemas"]["TargetRunEventsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    appendRunEvents: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AppendRunEventsRequest"];
            };
        };
        responses: {
            /** @description Events appended with updated durable cursor */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AppendRunEventsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    "X-Run-Latest-Event-Id": number;
                    "X-Run-Latest-External-Sequence": number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    getRunEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Positive integer ID of the event in this run.
                 * @example 1
                 */
                event_id: number;
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run event detail */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RunEvent"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listExactRunEvents: {
        parameters: {
            query?: {
                cursor?: string;
                end?: string;
                /** @description Filter by event class: `fact` for state changes or `delta` for streaming fragments. If omitted, returns both. */
                event_class?: "fact" | "delta";
                /** @description Filter by event_type. Repeat the query parameter for multiple values; comma-separated values remain a compatibility alias. Values within this filter use OR; different filters use AND. */
                event_type?: string[];
                include_descendants?: "true" | "false";
                is_error?: "true" | "false";
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                search?: string;
                sort_order?: "asc" | "desc";
                span_id?: string;
                start?: string;
                turn_id?: string;
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID, or the public run id (run_…) that run lists and getRun carry as run_id. Event reads resolve it as getRun does.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Exact persisted CloudEvents with a scope-bound physical-store continuation */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExactRunEventsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    appendExactRunEvents: {
        parameters: {
            query?: never;
            header?: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key"?: string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["AppendExactRunEventsRequest"];
            };
        };
        responses: {
            /** @description Events appended with exact decimal durable cursor */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["AppendExactRunEventsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    /** @description Latest persisted event identity as exact decimal text. */
                    "X-Run-Latest-Event-Id": string;
                    /** @description Latest external event sequence. */
                    "X-Run-Latest-External-Sequence": number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    getExactRunEvent: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Exact positive PostgreSQL physical event ID.
                 * @example 9007199254740993
                 */
                event_id: string;
                /**
                 * @description Run UUID, or the public run id (run_…) that run lists and getRun carry as run_id. Event reads resolve it as getRun does.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description One persisted CloudEvent by its exact decimal physical identity */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ExactRunEvent"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description State conflict, stale execution generation, or idempotency mismatch */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Service temporarily unavailable; retry the request */
            503: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 503;
                    };
                };
            };
        };
    };
    getRunEventsSummary: {
        parameters: {
            query?: {
                buckets?: number;
                end?: string;
                /** @description Filter by event class: `fact` for state changes or `delta` for streaming fragments. If omitted, returns both. */
                event_class?: "fact" | "delta";
                /** @description Filter by event_type. Repeat the query parameter for multiple values; comma-separated values remain a compatibility alias. Values within this filter use OR; different filters use AND. */
                event_type?: string[];
                include_descendants?: "true" | "false";
                is_error?: "true" | "false";
                search?: string;
                span_id?: string;
                start?: string;
                turn_id?: string;
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run event summary */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RunEventSummary"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
            /** @description Server error */
            500: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"];
                };
            };
        };
    };
    failRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
                /** @description Required for execution credentials. */
                "X-Veryfront-Run-Terminal-Token"?: string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FailRunRequest"];
            };
        };
        responses: {
            /** @description Run */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description The run is already terminal (conflicting terminal actions return 409) or the execution generation is stale. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    finalizeRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
                /** @description Required for execution credentials. */
                "X-Veryfront-Run-Terminal-Token"?: string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["FinalizeRunRequest"];
            };
        };
        responses: {
            /** @description Run */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description The run is already terminal (conflicting terminal actions return 409) or the execution generation is stale. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    createRunHeartbeat: {
        parameters: {
            query?: never;
            header?: {
                /** @description Opt in to atomic replacement of all five exact-child credentials on successful inherited heartbeat. */
                "x-veryfront-run-credential-rotation"?: "v2";
                /** @description Atomically accept this detached dispatch before starting execution. A duplicate returns 409. */
                "x-veryfront-run-dispatch-acceptance"?: "true";
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CreateRunHeartbeatRequestInput"];
            };
        };
        responses: {
            /** @description Execution lease renewal outcome */
            200: {
                headers: {
                    /** @description Present with all five replacement credentials after negotiated inherited v2 rotation. */
                    "X-Veryfront-Run-Credential-Rotation"?: "v2";
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RunHeartbeat"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Run is cancelled, terminal, or no longer owned by this execution generation. */
            409: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRunInputRequests: {
        parameters: {
            query?: {
                /** @description Filter by whether you can currently answer. Follow next cursors when a bounded scan returns a partial page. */
                can_respond?: "true" | "false";
                /** @description Opaque page_info.next cursor; reuse with unchanged filters and ordering. */
                cursor?: components["schemas"]["PaginationCursor"];
                /** @description Maximum number of records in a page, from 1 to 100. Defaults to 20. */
                limit?: number;
                /** @description Lifecycle status for the target record. */
                status?: "open" | "submitted" | "cancelled" | "expired";
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Input request page */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListInputRequestsResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    createRunInputRequest: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["CreateInputRequestRequestInput"];
            };
        };
        responses: {
            /** @description Input request created or idempotently replayed */
            201: {
                headers: {
                    /** @description Canonical input request URL. */
                    Location?: string;
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["InputRequest"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description No waiting tool call is recorded and tool_call_id was not supplied, or a duplicate open run/tool-call request exists. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRunModelCallInputs: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Model-call input references */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelCallInputReferencesPage"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRunModelCallUsage: {
        parameters: {
            query?: {
                cursor?: string;
                limit?: number;
            };
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Model-call usage references */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ModelCallUsageReferencesPage"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    pauseRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description A running agent without project-bound dispatch stop authority returns 409 RUN_NOT_PAUSABLE. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    resumeRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["ResumeRunRequest"];
            };
        };
        responses: {
            /** @description Run */
            202: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description The run is not waiting on the supplied signal: only a signal matching the current wait is accepted. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    getRunSnapshot: {
        parameters: {
            query?: never;
            header?: never;
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run stream snapshot */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["RunEventSnapshot"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    streamRunEvents: {
        parameters: {
            query?: {
                event_representation?: "run-events-v1" | "ag-ui";
            };
            header?: {
                /** @example example */
                "Last-Event-ID"?: string;
            };
            path: {
                /**
                 * @description Run UUID, or the public run id (run_…) that run lists and getRun carry as run_id. Event reads resolve it as getRun does.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Agent event stream */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "text/event-stream": string;
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    succeedRun: {
        parameters: {
            query?: never;
            header: {
                /**
                 * @description Caller-scoped retry key; replay the same request for at least 24 hours. A different payload with the same key returns 409.
                 * @example example-request-1
                 */
                "Idempotency-Key": string;
                /** @description Required for execution credentials. */
                "X-Veryfront-Run-Terminal-Token"?: string;
            };
            path: {
                /**
                 * @description Run UUID from the `id` field returned by `getRun`.
                 * @example 11111111-1111-4111-8111-111111111111
                 */
                run_id: string;
            };
            cookie?: never;
        };
        requestBody: {
            content: {
                "application/json": components["schemas"]["SucceedRunRequest"];
            };
        };
        responses: {
            /** @description Run */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["Run"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description The run is already terminal (conflicting terminal actions return 409) or the execution generation is stale. A changed payload with a reused Idempotency-Key also returns 409. */
            409: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 409;
                    };
                };
            };
            /** @description Request or final output exceeds its byte limit */
            413: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 413;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
    listRunEventTypes: {
        parameters: {
            query?: never;
            header?: never;
            path?: never;
            cookie?: never;
        };
        requestBody?: never;
        responses: {
            /** @description Run event type overview */
            200: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/json": components["schemas"]["ListRunEventTypesResponse"];
                };
            };
            /** @description Invalid request or cursor */
            400: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 400;
                    };
                };
            };
            /** @description Missing, invalid, or expired credentials */
            401: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 401;
                    };
                };
            };
            /** @description Insufficient resource permission or credential purpose */
            403: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 403;
                    };
                };
            };
            /** @description Resource not found or not visible */
            404: {
                headers: {
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 404;
                    };
                };
            };
            /** @description Rate limit exceeded */
            429: {
                headers: {
                    "Retry-After"?: number;
                    [name: string]: unknown;
                };
                content: {
                    "application/problem+json": components["schemas"]["Problem"] & {
                        /** @constant */
                        status?: 429;
                    };
                };
            };
        };
    };
}
