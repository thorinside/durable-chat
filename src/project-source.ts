import { randomBytes, timingSafeEqual } from "node:crypto";
import type { AppRuntime } from "./harness.ts";
import { captureProjectContext, readProjectContext, type PortableContext } from "./project-seed.ts";
import { prepareProjectTarget, replayProjectReceipt, type ProjectStoreOptions } from "./project-state.ts";
import { audienceOf, canonical, intentDigest, launchError, parseIntent, parseLaunchRequest, parseProof, type LaunchIntent, type LaunchReceipt, type LaunchRequest, type SourceIdentity, type SourceProof } from "./project-launch-protocol.ts";

type PendingIntent = { intent: LaunchIntent; proof: SourceProof; context?: PortableContext };
/** Private local-runtime closure. None of this object's capabilities belongs in a transcript or descriptor. */
export class ProjectLaunchSource {
	private identity?: SourceIdentity;
	private pending = new Map<string, PendingIntent>();
	private runtime: () => AppRuntime;
	private storeOptions: ProjectStoreOptions;
	constructor(runtime: () => AppRuntime, storeOptions: ProjectStoreOptions = {}) { this.runtime = runtime; this.storeOptions = storeOptions; }
	bind(mainId: string, runtimeId: string): void {
		this.pending.clear(); this.identity = { mainId, runtimeId };
	}
	unbind(): void { this.identity = undefined; this.pending.clear(); }
	hint(): SourceIdentity | undefined { return this.identity ? { ...this.identity } : undefined; }
	private assertSource(intent: LaunchIntent): void {
		if (!this.identity || canonical(intent.source) !== canonical(this.identity)) launchError("projectLaunchProofRejected");
	}
	async authorize(raw: unknown, input: LaunchRequest, audience: string): Promise<SourceProof> {
		const intent = parseIntent(raw);
		const request = parseLaunchRequest(input);
		this.assertSource(intent);
		if (intent.audience !== audienceOf(audience) || intent.requestId !== request.requestId || intent.selectors.projectId !== request.projectId || intent.selectors.checkoutId !== request.checkoutId) return launchError("projectLaunchProofRejected");
		for (const [id, pending] of this.pending) if (pending.intent.expiresAt <= Date.now()) this.pending.delete(id);
		const previous = this.pending.get(intent.launchId);
		if (previous) {
			if (canonical(previous.intent) !== canonical(intent)) return launchError("projectLaunchConflict");
			return structuredClone(previous.proof);
		}
		if (this.pending.size >= 8) return launchError("projectLaunchBusy");
		// Persistent dedupe precedes another checkpoint choice, even after a private callback reload.
		const receipt = replayProjectReceipt(intent, this.storeOptions);
		const context = receipt ? undefined : await captureProjectContext(this.runtime());
		const checkpoint = receipt?.checkpoint ?? context?.checkpoint;
		if (!checkpoint) return launchError("projectLaunchSourceRequired");
		const proof: SourceProof = { version: 1, source: { ...this.identity! }, checkpoint, intentHash: intentDigest(intent, checkpoint), capability: randomBytes(32).toString("hex") };
		this.pending.set(intent.launchId, { intent, proof, context });
		return structuredClone(proof);
	}
	/** The trusted runner must separately reauthorize this exact intent before calling the owner. */
	async execute(rawIntent: unknown, rawProof: unknown): Promise<LaunchReceipt> {
		const intent = parseIntent(rawIntent), proof = parseProof(rawProof);
		this.assertSource(intent);
		if (canonical(proof.source) !== canonical(this.identity)) return launchError("projectLaunchProofRejected");
		const pending = this.pending.get(intent.launchId);
		if (!pending || canonical(pending.intent) !== canonical(intent) || proof.intentHash !== intentDigest(intent, proof.checkpoint) || canonical(pending.proof.checkpoint) !== canonical(proof.checkpoint) || !timingSafeEqual(Buffer.from(proof.capability), Buffer.from(pending.proof.capability))) return launchError("projectLaunchProofRejected");
		const receipt = replayProjectReceipt(intent, this.storeOptions);
		if (receipt) return prepareProjectTarget(intent, undefined, this.storeOptions);
		if (!pending.context) return launchError("projectLaunchInterrupted");
		const current = await readProjectContext(this.runtime(), proof.checkpoint);
		if (current.hash !== pending.context.hash) return launchError("projectLaunchProofRejected");
		this.assertSource(parseIntent(intent));
		// Keep the consumed capability in memory until expiry for identical lost-result retries only.
		// The immutable target receipt, not this volatile map, prevents another seed after publication.
		const prepared = await prepareProjectTarget(intent, pending.context, this.storeOptions);
		pending.context = undefined;
		return prepared;
	}
}
