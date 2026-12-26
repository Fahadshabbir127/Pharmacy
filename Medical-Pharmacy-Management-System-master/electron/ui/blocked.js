/* Phase 1 ownership: explains why the pharmacy data was not opened (state from the address: blocked.html#STATE). */
(() => {
  'use strict';
  const ADMIN = 'Ask the computer\'s Windows administrator to run the BrainPharmX administrator procedure (see the installation guide).';
  const STATES = {
    NOT_REGISTERED: ['This computer has no pharmacy owner yet', 'BrainPharmX keeps the pharmacy data for ONE designated Windows account on this computer. That account has not been registered yet.', `${ADMIN} Registration needs an administrator once; normal use does not.`],
    MIGRATION_REQUIRED: ['The existing pharmacy data needs an owner', 'This computer already has pharmacy data from an earlier version, but no Windows account is registered as its owner yet. Nothing was changed.', `${ADMIN} The administrator checks which account the data belongs to before anything changes.`],
    WRONG_ACCOUNT: ['This pharmacy belongs to another Windows account', 'BrainPharmX on this computer is set up for a different Windows account. Other accounts cannot open the pharmacy data.', 'Sign in to Windows with the pharmacy\'s account, or ask the administrator if that account is no longer available.'],
    RECORD_INVALID: ['The pharmacy owner record cannot be read', 'The record of which Windows account owns the pharmacy data is damaged or unreadable. Nothing was changed.', ADMIN],
    ADMIN_OPERATION_INCOMPLETE: ['An administrator operation did not finish', 'A registration, upgrade or recovery of the pharmacy owner was interrupted (for example by a restart). The data stays closed until it is finished or undone.', `${ADMIN} The procedure resumes or undoes the unfinished step.`],
    PATH_UNSAFE: ['The pharmacy data folder looks unsafe', 'A folder BrainPharmX uses is a link or is not a normal folder. To protect the pharmacy data, it was not opened.', ADMIN],
    PATH_UNTRUSTED: ['The pharmacy data folder could not be located reliably', 'Windows reported conflicting locations for the shared application data folder. This happens when the app is started in an unusual way (for example as another user from a script).', 'Start BrainPharmX normally from the Start menu or desktop shortcut. If this keeps happening, ask the administrator.'],
    IDENTITY_UNVERIFIED: ['Your Windows account could not be checked', 'BrainPharmX could not read which Windows account is running it (Windows PowerShell may be blocked or restricted on this computer).', ADMIN],
    ELEVATED_NOT_ALLOWED: ['Please start BrainPharmX normally', 'BrainPharmX was started "as administrator". Normal pharmacy work must not run with administrator rights.', 'Close this window and start BrainPharmX from the Start menu or desktop shortcut, without "Run as administrator".'],
    CERT_KEY_UNREADABLE: ['The pharmacy\'s security certificate cannot be used', 'The certificate this computer uses for its secure connections cannot be decrypted by this Windows account (for example after an administrator reset the account\'s password). Nothing was deleted or replaced.', `${ADMIN} After the recovery, other pharmacy computers must be paired again.`],
  };
  const code = (location.hash || '').replace(/^#/, '').replace(/[^A-Z_]/g, '').slice(0, 40);
  const s = STATES[code] || ['BrainPharmX cannot open the pharmacy data', 'The pharmacy data was not opened.', ADMIN];
  document.getElementById('title').textContent = s[0];
  document.getElementById('text').textContent = s[1];
  document.getElementById('action').textContent = s[2];
  document.getElementById('code').textContent = code || 'UNKNOWN';
  document.getElementById('close').addEventListener('click', () => window.close());
})();
