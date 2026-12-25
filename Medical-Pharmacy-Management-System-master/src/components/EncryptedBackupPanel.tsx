/**
 * Module 9 Group A: encrypted backups (.btbackup) in Settings.
 *  - backup password: set once, change with the current password (never shown or returned by the server)
 *  - "Back up now" with progress, last verified backup and a stale warning (> 26 h)
 *  - backup history, restore of a listed backup or of a .btbackup file chosen by the user
 * Every action is checked again by the server (ADMIN, host computer only); this screen only explains the result.
 * DATA-001: an UNCERTAIN password state (a save that could not be confirmed) pauses backups and is explained here.
 * DATA-002: every restore request carries its own unguessable id; when it ends without a definite answer (timeout,
 * connection lost), the screen asks the server for the outcome recorded under exactly that id (never by time) and
 * states what data is in use only as the server recorded it.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CheckCircle, Database, Eye, EyeOff, HardDriveDownload, History, Key, Lock, RefreshCw, RotateCcw, ShieldCheck, Upload } from 'lucide-react';
import { api, ApiError, newRestoreRequestId, type BackupHistoryRow, type EncryptedBackupStatus, type RestoreRecord, type RestoreResponse } from '../lib/api';

const STAGE_LABELS: Record<string, string> = {
  prepare: 'Preparing', snapshot: 'Copying the database', inspect: 'Checking the copy', encrypt: 'Encrypting',
  verify: 'Verifying the backup', publish: 'Saving the backup',
};
const STATUS_STYLES: Record<string, string> = {
  VERIFIED: 'bg-emerald-950 text-emerald-300 border-emerald-800',
  UNVERIFIED: 'bg-amber-950 text-amber-300 border-amber-800',
  FAILED: 'bg-rose-950 text-rose-300 border-rose-800',
  CANCELLED: 'bg-slate-800 text-slate-300 border-slate-700',
  INTERRUPTED: 'bg-rose-950 text-rose-300 border-rose-800',
};
const KIND_LABELS: Record<string, string> = { manual: 'Manual', scheduled: 'Automatic', onclose: 'On close', prerestore: 'Before restore' };

const fmtDate = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString() : '-');
const fmtBytes = (n: number | null | undefined) => (typeof n === 'number' ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`) : '-');
const errText = (e: unknown, fallback: string) => (e instanceof ApiError || e instanceof Error ? e.message || fallback : fallback);
/** the request may or may not have reached the server (timeout, connection lost, desktop proxy without an answer) */
const outcomeUnknown = (e: unknown) => e instanceof ApiError && (e.outcome === 'UNKNOWN' || [0, 502, 503, 504].includes(e.status));
const RESTORE_DONE = 'Database restored successfully! All data and settings have been restored.';
const HISTORY_PENDING_NOTE = 'The backup history could not be updated now; it is updated at the next start of the program.';
/** what data is in use, exactly as the server recorded it (no claim when it is not established) */
const dataStateText = (d: RestoreRecord['dataState']) => {
  if (d === 'RESTORED') return 'the restored data is in use';
  if (d === 'ROLLED_BACK') return 'your previous data was put back from the safety copy';
  if (d === 'UNCHANGED') return 'your data was not changed';
  return 'it is not known which data is in use: check your data and the backup history before continuing';
};
const restoreOutcomeText = (r: RestoreRecord) => {
  if (r.state === 'SUCCEEDED') return 'completed successfully';
  if (r.state === 'RESTORED_HISTORY_PENDING') return `completed; the restored data is in use. ${HISTORY_PENDING_NOTE}`;
  if (r.state === 'RECEIVED' || r.state === 'RUNNING') return 'still running';
  if (r.state === 'REFUSED') return `was not started (${r.code}); ${dataStateText(r.dataState)}`;
  return `did not complete (${r.code}); ${dataStateText(r.dataState)}`;
};
const canRestoreRow = (r: BackupHistoryRow) => !!r.fileName && !r.deletedAt && (r.status === 'VERIFIED' || r.status === 'UNVERIFIED');

type Msg = { type: 'success' | 'error'; text: string } | null;

const Notice: React.FC<{ msg: Msg }> = ({ msg }) => (msg ? (
  <div className={`p-3 rounded-xl text-xs flex items-start gap-2 ${msg.type === 'success' ? 'bg-emerald-950/90 border border-emerald-800 text-emerald-200' : 'bg-rose-950/90 border border-rose-800 text-rose-200'}`}>
    {msg.type === 'success' ? <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" /> : <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />}
    <span>{msg.text}</span>
  </div>
) : null);

const PasswordInput: React.FC<{ value: string; onChange: (v: string) => void; placeholder: string; show: boolean; autoComplete?: string }> = ({ value, onChange, placeholder, show, autoComplete }) => (
  <input
    type={show ? 'text' : 'password'}
    value={value}
    onChange={(e) => onChange(e.target.value)}
    placeholder={placeholder}
    autoComplete={autoComplete ?? 'new-password'}
    className="w-full bg-slate-800 text-white p-2.5 rounded-xl border border-slate-700 focus:outline-none focus:border-emerald-500 font-mono text-xs"
  />
);

export const EncryptedBackupPanel: React.FC = () => {
  const [status, setStatus] = useState<EncryptedBackupStatus | null>(null);
  const [loadError, setLoadError] = useState<{ text: string; hostOnly: boolean } | null>(null);
  const [loading, setLoading] = useState(true);

  // password form
  const [showPwdForm, setShowPwdForm] = useState(false);
  const [currentPwd, setCurrentPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [ack, setAck] = useState(false);
  const [showPwds, setShowPwds] = useState(false);
  const [pwdMsg, setPwdMsg] = useState<Msg>(null);
  const [savingPwd, setSavingPwd] = useState(false);

  // backup / restore
  const [backupMsg, setBackupMsg] = useState<Msg>(null);
  const [starting, setStarting] = useState(false);
  const [restoreMsg, setRestoreMsg] = useState<Msg>(null);
  const [restoring, setRestoring] = useState(false);
  const [restoreRow, setRestoreRow] = useState<string | null>(null);
  const [rowPassword, setRowPassword] = useState('');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPassword, setUploadPassword] = useState('');
  const [showRestorePwd, setShowRestorePwd] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);
  const lastJobState = useRef<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api.getBackupStatus();
      setStatus(s);
      setLoadError(null);
      // report the end of a backup that this screen saw running
      if (lastJobState.current === 'RUNNING' && s.job.state !== 'RUNNING') {
        if (s.job.state === 'SUCCEEDED') {
          setBackupMsg({ type: 'success', text: `Backup created and verified: ${s.job.fileName} (${fmtBytes(s.job.fileBytes)}).${s.job.historyRecorded === false ? ' Its history entry could not be saved now; it will be added at the next start.' : ''}` });
        } else if (s.job.state === 'FAILED') {
          setBackupMsg({ type: 'error', text: `The backup failed: ${s.job.message || 'unknown error'} Your data is unchanged.` });
        }
      }
      lastJobState.current = s.job.state;
    } catch (e) {
      const hostOnly = e instanceof ApiError && e.code === 'BACKUP_HOST_ONLY';
      setLoadError({ text: hostOnly ? 'Encrypted backups can only be created and restored on the main (host) computer of the pharmacy.' : errText(e, 'The backup status could not be loaded.'), hostOnly });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // poll while a backup or restore is running
  const running = status?.job.state === 'RUNNING' || !!status?.busy;
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => { void load(); }, 1500);
    return () => clearInterval(t);
  }, [running, load]);

  const pwdState = status?.password.state ?? 'NOT_SET';

  const savePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwdMsg(null);
    if (newPwd !== confirmPwd) { setPwdMsg({ type: 'error', text: 'The new password and its confirmation do not match.' }); return; }
    if (!ack) { setPwdMsg({ type: 'error', text: 'Confirm that you have written the password down: it cannot be recovered.' }); return; }
    setSavingPwd(true);
    try {
      const r = await api.setBackupPassword({ newPassword: newPwd, confirmPassword: confirmPwd, currentPassword: pwdState === 'SET' ? currentPwd : undefined, acknowledged: ack });
      setPwdMsg({ type: 'success', text: r.message });
      setCurrentPwd(''); setNewPwd(''); setConfirmPwd(''); setAck(false); setShowPwdForm(false);
      await load();
    } catch (err) {
      setPwdMsg({ type: 'error', text: errText(err, 'The backup password could not be saved.') });
      await load(); // the server decides the resulting state (e.g. UNCERTAIN when the save could not be confirmed)
    } finally {
      setSavingPwd(false);
    }
  };

  const startBackup = async () => {
    setBackupMsg(null);
    setStarting(true);
    try {
      const r = await api.runManualBackup();
      lastJobState.current = 'RUNNING';
      setStatus((s) => (s ? { ...s, job: r.job, busy: true } : s));
      await load();
    } catch (err) {
      setBackupMsg({ type: 'error', text: errText(err, 'The backup could not be started.') });
    } finally {
      setStarting(false);
    }
  };

  const confirmRestore = (what: string) => window.confirm(
    `RESTORE ${what}?\n\nAll current data (sales, stock, customers, users and settings) will be replaced by the data in this backup. ` +
    'A safety copy of the current database is kept first, and the restore is undone automatically if it fails.\n\nContinue?');

  const afterRestore = (r: RestoreResponse) => {
    setRestoreMsg({ type: 'success', text: `${r.message}${r.historyReconciled === false ? ` ${r.warning || HISTORY_PENDING_NOTE}` : ''} Reloading...` });
    setTimeout(() => window.location.reload(), r.historyReconciled === false ? 6000 : 2000);
  };

  /** DATA-002: no definite answer: ask the server for the outcome recorded under this request's own id */
  const resolveUnknownRestore = async (requestId: string) => {
    setRestoreMsg({ type: 'error', text: 'No answer was received in time, so the result of the restore is not known yet. Checking with the server... Do not start another restore.' });
    const deadline = Date.now() + 180_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      let r: RestoreRecord;
      try {
        r = await api.getRestoreOutcome(requestId);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) {
          setRestoreMsg({ type: 'error', text: 'Your sign-in is no longer valid (the database may have been replaced). Sign in again, then check your data and the backup history before doing anything else.' });
          return;
        }
        // 404 (not received, or the program restarted) or the backend is restarting: keep asking until the deadline
        continue;
      }
      if (r.state === 'RECEIVED' || r.state === 'RUNNING') continue;
      if (r.state === 'SUCCEEDED' || r.state === 'RESTORED_HISTORY_PENDING') {
        afterRestore(r.state === 'SUCCEEDED' ? { message: RESTORE_DONE } : { message: RESTORE_DONE, historyReconciled: false, warning: HISTORY_PENDING_NOTE });
        return;
      }
      setRestoreMsg({ type: 'error', text: `The restore ${restoreOutcomeText(r)}. Check the backup history before trying again.` });
      return;
    }
    setRestoreMsg({ type: 'error', text: 'The result of the restore could not be determined. Do NOT restore again yet. If the program restarted, it finishes or undoes an interrupted restore automatically: sign in again, then check your data and the backup history.' });
  };

  const restoreListed = async (row: BackupHistoryRow) => {
    setRestoreMsg(null);
    if (!rowPassword) { setRestoreMsg({ type: 'error', text: 'Enter the password this backup was made with.' }); return; }
    if (!confirmRestore(`the backup of ${fmtDate(row.finishedAt)}`)) return;
    setRestoring(true);
    const requestId = newRestoreRequestId();
    try {
      const r = await api.restoreListedBackup(row.fileName!, rowPassword, requestId);
      setRowPassword(''); setRestoreRow(null);
      afterRestore(r);
    } catch (err) {
      if (outcomeUnknown(err)) { setRowPassword(''); setRestoreRow(null); await resolveUnknownRestore(requestId); }
      else setRestoreMsg({ type: 'error', text: errText(err, 'The restore failed. Your data is unchanged.') });
    } finally {
      setRestoring(false);
    }
  };

  const restoreUploaded = async () => {
    setRestoreMsg(null);
    if (!uploadFile) { setRestoreMsg({ type: 'error', text: 'Choose a backup file (.btbackup).' }); return; }
    if (!uploadPassword) { setRestoreMsg({ type: 'error', text: 'Enter the password this backup was made with.' }); return; }
    if (status && uploadFile.size > status.restoreMaxFileBytes) { setRestoreMsg({ type: 'error', text: 'This backup file is larger than the supported size for a restore. Your data is unchanged.' }); return; }
    if (!confirmRestore(`the file "${uploadFile.name}"`)) return;
    setRestoring(true);
    const requestId = newRestoreRequestId();
    try {
      const bytes = await uploadFile.arrayBuffer();
      const r = await api.restoreUploadedBackup(bytes, uploadPassword, requestId);
      setUploadPassword(''); setUploadFile(null);
      if (fileInput.current) fileInput.current.value = '';
      afterRestore(r);
    } catch (err) {
      if (outcomeUnknown(err)) { setUploadPassword(''); await resolveUnknownRestore(requestId); }
      else setRestoreMsg({ type: 'error', text: errText(err, 'The restore failed. Your data is unchanged.') });
    } finally {
      setRestoring(false);
    }
  };

  const card = 'bg-slate-900 p-5 rounded-2xl border border-slate-800 shadow-xl space-y-4';
  const header = (icon: React.ReactNode, title: string) => (
    <h3 className="font-bold text-white text-sm pb-2 border-b border-slate-800 flex items-center space-x-2">{icon}<span>{title}</span></h3>
  );

  if (loading) {
    return <div className={card}>{header(<ShieldCheck className="w-4 h-4 text-emerald-400" />, 'Encrypted Backups')}<p className="text-xs text-slate-400">Loading...</p></div>;
  }
  if (loadError || !status) {
    return (
      <div className={card}>
        {header(<ShieldCheck className="w-4 h-4 text-emerald-400" />, 'Encrypted Backups')}
        <Notice msg={{ type: 'error', text: loadError?.text || 'The backup status could not be loaded.' }} />
        {!loadError?.hostOnly && <button onClick={() => { setLoading(true); void load(); }} className="text-xs text-emerald-400 hover:underline">Try again</button>}
      </div>
    );
  }

  const job = status.job;
  const pct = job.state === 'RUNNING' && job.bytesTotal > 0 ? Math.min(100, Math.round((job.bytesDone / job.bytesTotal) * 100)) : null;

  return (
    <div className="space-y-6">
      {/* Status + manual backup */}
      <div className={card}>
        {header(<ShieldCheck className="w-4 h-4 text-emerald-400" />, 'Encrypted Backups')}
        <div className={`p-3 rounded-xl border text-xs flex items-start gap-2 ${status.stale ? 'bg-amber-950/80 border-amber-800 text-amber-200' : 'bg-emerald-950/80 border-emerald-800 text-emerald-200'}`}>
          {status.stale ? <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" /> : <CheckCircle className="w-4 h-4 text-emerald-400 shrink-0" />}
          <div>
            <div className="font-bold">Last verified backup: {status.lastVerified ? fmtDate(status.lastVerified.finishedAt) : 'none yet'}</div>
            {status.stale && <div>{status.lastVerified ? `It is older than ${status.staleAfterHours} hours.` : 'No verified backup exists.'} Create a backup now.</div>}
            {!status.historyAvailable && <div>The backup history could not be read.</div>}
          </div>
        </div>

        {pwdState !== 'SET' && (
          <Notice msg={{ type: 'error', text: pwdState === 'UNREADABLE'
            ? 'The saved backup password cannot be read on this computer or Windows account. Set the backup password again below before making a backup. Older backups still need the password they were made with.'
            : pwdState === 'UNCERTAIN'
              ? 'Backups are paused: saving the new backup password could not be confirmed, so it is not known which password is stored. Wait a moment and reload this screen, or set the backup password again below.'
              : 'Set a backup password below before making the first backup.' }} />
        )}

        <button
          onClick={startBackup}
          disabled={pwdState !== 'SET' || running || starting || restoring}
          className="w-full bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 disabled:text-slate-400 text-white font-bold py-2.5 px-4 rounded-xl flex items-center justify-center space-x-2 text-xs"
        >
          {running || starting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <HardDriveDownload className="w-4 h-4" />}
          <span>{job.state === 'RUNNING' ? 'Backup in progress...' : running ? 'Busy (backup or restore running)...' : 'Back up now'}</span>
        </button>

        {job.state === 'RUNNING' && (
          <div className="space-y-1 text-xs text-slate-300">
            <div>{STAGE_LABELS[job.stage || ''] || 'Working'}{pct !== null ? ` - ${pct}%` : ''}</div>
            <div className="w-full h-2 bg-slate-800 rounded-full overflow-hidden">
              <div className="h-2 bg-emerald-500 transition-all" style={{ width: `${pct ?? 5}%` }} />
            </div>
            <div className="text-[10px] text-slate-500">You can keep working; the pharmacy stays usable during the backup.</div>
          </div>
        )}
        <Notice msg={backupMsg} />
      </div>

      {/* Backup password */}
      <div className={card}>
        {header(<Key className="w-4 h-4 text-emerald-400" />, 'Backup Password')}
        <div className="p-3 rounded-xl bg-amber-950/70 border border-amber-800 text-amber-200 text-xs space-y-1">
          <div className="font-bold flex items-center gap-1.5"><Lock className="w-3.5 h-3.5" /> Write this password down and keep it safe.</div>
          <div>Every backup is encrypted with it. It <strong>cannot be recovered</strong>: without it, a backup cannot be restored on a new or repaired computer.</div>
        </div>
        <div className="text-xs text-slate-300">
          Status: <strong>{pwdState === 'SET' ? 'set' : pwdState === 'UNREADABLE' ? 'cannot be read on this computer' : pwdState === 'UNCERTAIN' ? 'not confirmed (backups paused)' : 'not set'}</strong>
          {status.password.changedAt && <span className="text-slate-400"> · last changed {fmtDate(status.password.changedAt)}</span>}
          {!status.password.persistent && <span className="text-amber-300"> (development mode: kept in memory only until the server stops)</span>}
          {status.password.persistent && !status.password.storageAvailable && <span className="text-rose-300"> - secure storage (Windows data protection) is not available, so a password cannot be saved on this computer.</span>}
        </div>
        <Notice msg={pwdMsg} />

        {(!showPwdForm && pwdState === 'SET') ? (
          <button onClick={() => { setShowPwdForm(true); setPwdMsg(null); }} className="w-full bg-slate-800 hover:bg-slate-700 text-white font-bold py-2.5 px-4 rounded-xl text-xs border border-slate-700">
            Change backup password
          </button>
        ) : (
          <form onSubmit={savePassword} className="space-y-3 text-xs">
            {pwdState === 'SET' && (
              <div>
                <label className="block text-slate-300 font-semibold mb-1">Current backup password *</label>
                <PasswordInput value={currentPwd} onChange={setCurrentPwd} placeholder="Current password" show={showPwds} autoComplete="current-password" />
              </div>
            )}
            <div>
              <label className="block text-slate-300 font-semibold mb-1">{pwdState === 'SET' ? 'New backup password *' : 'Backup password *'}</label>
              <PasswordInput value={newPwd} onChange={setNewPwd} placeholder="At least 10 characters, letters and digits/symbols" show={showPwds} />
            </div>
            <div>
              <label className="block text-slate-300 font-semibold mb-1">Repeat the password *</label>
              <PasswordInput value={confirmPwd} onChange={setConfirmPwd} placeholder="Repeat the password" show={showPwds} />
            </div>
            <label className="flex items-center gap-2 text-slate-400">
              <input type="checkbox" checked={showPwds} onChange={(e) => setShowPwds(e.target.checked)} /> Show passwords
            </label>
            {pwdState === 'SET' && (
              <p className="text-[11px] text-amber-300">Backups made before the change still need the <strong>previous</strong> password. Keep it as well.</p>
            )}
            <label className="flex items-start gap-2 text-slate-300">
              <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} className="mt-0.5" />
              <span>I have written this password down. I understand it cannot be recovered and that backups cannot be restored without it.</span>
            </label>
            <div className="flex gap-2">
              <button type="submit" disabled={savingPwd || (status.password.persistent && !status.password.storageAvailable)}
                className="flex-1 bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-700 text-white font-bold py-2.5 px-4 rounded-xl flex items-center justify-center space-x-2">
                {savingPwd ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Key className="w-4 h-4" />}
                <span>{pwdState === 'SET' ? 'Change password' : 'Save password'}</span>
              </button>
              {pwdState === 'SET' && (
                <button type="button" onClick={() => { setShowPwdForm(false); setCurrentPwd(''); setNewPwd(''); setConfirmPwd(''); setAck(false); }}
                  className="px-4 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-xl border border-slate-700">Cancel</button>
              )}
            </div>
          </form>
        )}
      </div>

      {/* History + restore */}
      <div className={card}>
        {header(<History className="w-4 h-4 text-emerald-400" />, 'Backup History & Restore')}
        <Notice msg={restoreMsg} />
        {status.recentRestores.length > 0 && (
          <div className="text-xs text-slate-400">
            Last restore (since the program started): {fmtDate(status.recentRestores[0].receivedAt)} - {restoreOutcomeText(status.recentRestores[0])}
          </div>
        )}
        {status.history.length === 0 ? (
          <p className="text-xs text-slate-400">No backups yet.</p>
        ) : (
          <div className="space-y-2 max-h-96 overflow-y-auto pr-1">
            {status.history.map((r) => (
              <div key={r.attemptId} className="bg-slate-800/60 p-3 rounded-xl border border-slate-700 text-xs space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-white font-semibold">{fmtDate(r.finishedAt)} <span className="text-slate-400 font-normal">· {KIND_LABELS[r.kind] || r.kind}</span></div>
                  <span className={`px-2 py-0.5 rounded-full border text-[10px] font-bold ${STATUS_STYLES[r.status] || STATUS_STYLES.CANCELLED}`}>{r.status}</span>
                </div>
                <div className="text-slate-400 break-all">
                  {r.fileName ? <>{r.fileName} · {fmtBytes(r.fileBytes)}</> : 'no file'}
                  {r.deletedAt && <span className="text-slate-500"> · file removed ({r.deletedReason?.toLowerCase()})</span>}
                  {r.errorCode && <span className="text-rose-300"> · error {r.errorCode}{r.errorStage ? ` (${r.errorStage})` : ''}</span>}
                  {r.status === 'UNVERIFIED' && <span className="text-amber-300"> · found on disk, not checked</span>}
                </div>
                {canRestoreRow(r) && (restoreRow === r.attemptId ? (
                  <div className="space-y-2">
                    <PasswordInput value={rowPassword} onChange={setRowPassword} placeholder="Password this backup was made with" show={showRestorePwd} autoComplete="off" />
                    <div className="flex gap-2">
                      <button onClick={() => restoreListed(r)} disabled={restoring || running}
                        className="flex-1 bg-rose-700 hover:bg-rose-600 disabled:bg-slate-700 text-white font-bold py-2 rounded-xl flex items-center justify-center gap-1.5">
                        {restoring ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <RotateCcw className="w-3.5 h-3.5" />}<span>Restore this backup</span>
                      </button>
                      <button onClick={() => setShowRestorePwd(!showRestorePwd)} className="px-3 bg-slate-800 rounded-xl border border-slate-700 text-slate-300">
                        {showRestorePwd ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                      <button onClick={() => { setRestoreRow(null); setRowPassword(''); }} className="px-3 bg-slate-800 rounded-xl border border-slate-700 text-slate-300">Cancel</button>
                    </div>
                  </div>
                ) : (
                  <button onClick={() => { setRestoreRow(r.attemptId); setRowPassword(''); setRestoreMsg(null); }} disabled={restoring || running}
                    className="text-rose-300 hover:text-rose-200 font-semibold flex items-center gap-1"><RotateCcw className="w-3.5 h-3.5" /> Restore...</button>
                ))}
              </div>
            ))}
          </div>
        )}

        <div className="bg-slate-800/60 p-4 rounded-xl border border-slate-700 space-y-3 text-xs">
          <div className="font-bold text-white flex items-center space-x-1.5"><Upload className="w-4 h-4 text-emerald-400" /><span>Restore from a backup file (.btbackup)</span></div>
          <p className="text-slate-400">For example a backup copied from a USB drive or another computer. You need the password it was made with.</p>
          <input ref={fileInput} type="file" accept=".btbackup" onChange={(e) => setUploadFile(e.target.files?.[0] ?? null)}
            className="w-full text-slate-300 file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border-0 file:bg-slate-700 file:text-white" />
          <PasswordInput value={uploadPassword} onChange={setUploadPassword} placeholder="Password this backup was made with" show={showRestorePwd} autoComplete="off" />
          <button onClick={restoreUploaded} disabled={restoring || running || !uploadFile}
            className="w-full bg-rose-700 hover:bg-rose-600 disabled:bg-slate-700 disabled:text-slate-400 text-white font-bold py-2.5 px-4 rounded-xl flex items-center justify-center space-x-2">
            {restoring ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Database className="w-4 h-4" />}<span>Restore from file</span>
          </button>
        </div>
      </div>
    </div>
  );
};
