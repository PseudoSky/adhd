/**
 * @adhd/stealth-core-browser: src/lib/webauthn/types.ts
 *
 * Shapes of the passkey store and of one WebAuthn ceremony. Nothing here is specific to a site.
 */

/** A passkey in the shape of the CDP `WebAuthn.Credential`. Binary fields are standard base64. Secret: never log or return it. */
export interface Passkey {
  credentialId: string;
  rpId: string;
  /** PKCS#8 private key. */
  privateKey: string;
  userHandle?: string;
  signCount: number;
  isResidentCredential: boolean;
  userName?: string;
  userDisplayName?: string;
  backupEligibility?: boolean;
  backupState?: boolean;
}

/** A visible form field of a page. Its typed value is never read into this. */
export interface PageField {
  selector: string;
  type: string;
  label: string;
  filled: 'yes' | 'no';
}

/** A visible control that can be clicked. */
export interface PageControl {
  selector: string;
  text: string;
}

/** What a page shows, for a caller that has to decide what to click or fill. All text is untrusted page content. */
export interface PageHints {
  url: string;
  title: string;
  text: string;
  fields: PageField[];
  controls: PageControl[];
}

/** `needs_action`: the deadline passed with no WebAuthn request answered. `closed`: the page or browser went away first. */
export type CeremonyOutcome =
  | 'signed'
  | 'registered'
  | 'needs_action'
  | 'closed';

/** What happened to the checkbox a caller asked to have ticked. `failed`: it is there but could not be ticked. */
export type CheckboxOutcome =
  | 'checked'
  | 'already_checked'
  | 'not_found'
  | 'failed';

export interface CeremonyResult {
  outcome: CeremonyOutcome;
  /** Relying party ids that were signed for or registered. */
  rpIds: string[];
  /** The last URL of the page, without query or fragment. */
  finalUrl: string;
  /** Present for `needs_action`. */
  page?: PageHints;
  /** How long the call waited for another authentication on the same port to finish. */
  lockWaitMs?: number;
  /** Present when a checkbox was asked for. */
  checkbox?: CheckboxOutcome;
  /** What to do next, when something is left to do. */
  hint?: string;
}
