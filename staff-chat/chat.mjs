const byId = id => document.getElementById(id);
const settings = JSON.parse(byId('staff-chat-config').textContent);
const PAGE = 40;
const VIEW_LIMIT = 240;
const SDK = 'https://www.gstatic.com/firebasejs/12.7.0';
const dateFormat = new Intl.DateTimeFormat('ja-JP', { dateStyle: 'short', timeStyle: 'short' });
const messages = byId('messages');
const composer = byId('composer');
const status = byId('status');
let current;
let opening;

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, onClick) {
  const node = element('button', text);
  node.type = 'button';
  node.addEventListener('click', onClick);
  return node;
}

function configure(firebase) {
  return !!firebase?.apiKey && !!firebase?.appId && !!firebase?.projectId
    && firebase.authDomain === firebase.projectId + '.firebaseapp.com';
}

async function session(action, signal, sessionId) {
  const response = await fetch('/api/chat/firebase-session', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', 'X-Staff-Chat': '1' },
    body: JSON.stringify(sessionId ? { action, sessionId } : { action })
  });
  if (!response.ok) throw new Error('session-unavailable');
  const result = await response.json();
  if (typeof result.sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.sessionId)
    || (sessionId && sessionId !== result.sessionId) || !Number.isSafeInteger(result.absoluteExpiresAt) || !Number.isSafeInteger(result.idleUntil)
    || result.absoluteExpiresAt <= Date.now() || result.idleUntil <= Date.now()
    || result.idleUntil > result.absoluteExpiresAt) throw new Error('invalid-session');
  return result;
}

function expire(state, lease) {
  state.lease = lease;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => close('操作がなかったか、認証期限に達しました。認証済み端末で再度開いてください。'),
    Math.max(0, Math.min(lease.absoluteExpiresAt, lease.idleUntil) - Date.now()));
}

function unsub(state) {
  for (const dispose of state.listeners.splice(0)) dispose();
}

function clearRoom() {
  byId('room').hidden = true;
  byId('access').hidden = false;
  byId('admin').hidden = true;
  byId('pinned').replaceChildren();
  byId('pinned').hidden = true;
  byId('staff-list').replaceChildren();
  byId('staff-form').reset();
  byId('more-staff').disabled = false;
  byId('unread').textContent = '';
  byId('unread').hidden = true;
  byId('search').value = '';
  messages.replaceChildren();
  composer.reset();
  byId('reply').hidden = true;
  byId('reply').querySelector('span').textContent = '';
  status.textContent = '';
}

function close(message = 'チャットを閉じました。') {
  opening?.abort();
  opening = undefined;
  const state = current;
  current = undefined;
  clearRoom();
  byId('access-status').textContent = message;
  byId('connect').disabled = !configure(settings.firebase);
  if (!state) return;
  state.stop.abort();
  clearTimeout(state.timer);
  unsub(state);
  state.records.clear();
  state.replies.clear();
  state.user = undefined;
  void release(state);
}

async function release(state) {
  if (state.released) return;
  state.released = true;
  await Promise.allSettled([state.firebaseAuth.signOut(state.auth), state.fs.terminate(state.db)]);
  await state.core.deleteApp(state.app).catch(() => {});
}

function stillOpen(state) {
  return state === current && !state.stop.signal.aborted;
}

function handleError(state, error) {
  if (!stillOpen(state)) return;
  if (error?.code === 'permission-denied' || error?.code === 'unauthenticated') {
    close('アクセスできません。認証と職員の登録状態を確認してください。');
    return;
  }
  close('チャットの接続状態を確認できません。接続を確認して再度開いてください。');
}

function render(state) {
  if (!stillOpen(state)) return;
  const term = byId('search').value.trim().toLocaleLowerCase('ja-JP');
  const entries = [...state.records.values()].sort((a, b) => {
    return b.createdAt.seconds - a.createdAt.seconds
      || b.createdAt.nanoseconds - a.createdAt.nanoseconds
      || (a.id > b.id ? -1 : 1);
  });
  for (const item of entries.splice(VIEW_LIMIT)) state.records.delete(item.id);
  state.newest = entries[0];
  byId('mark').disabled = !state.newest;
  byId('older').disabled = !state.historyCursor || state.historyDone || entries.length >= VIEW_LIMIT;
  const shown = entries.filter(item => !term || (item.alias + '\n' + item.text).toLocaleLowerCase('ja-JP').includes(term));
  const unread = entries.filter(item => item.senderUid !== state.user.uid && (
    !state.receipt || item.createdAt.seconds > state.receipt.readAt.seconds
    || (item.createdAt.seconds === state.receipt.readAt.seconds && (
      item.createdAt.nanoseconds > state.receipt.readAt.nanoseconds
      || (item.createdAt.nanoseconds === state.receipt.readAt.nanoseconds && item.id > state.receipt.messageId)
    ))
  )).length;
  byId('unread').hidden = unread === 0;
  byId('unread').textContent = `表示履歴内の未読 ${unread}件`;
  const list = document.createDocumentFragment();
  for (const item of shown) {
    const row = element('li');
    const time = element('time', dateFormat.format(item.createdAt.toDate()));
    time.dateTime = item.createdAt.toDate().toISOString();
    row.append(element('strong', item.alias), time);
    if (item.replyTo) {
      const target = state.records.get(item.replyTo) || state.replies.get(item.replyTo);
      if (target) row.append(element('p', `${target.alias}への返信　${target.text.slice(0, 100)}`));
      else row.append(button('返信先を表示', () => void displayReplySource(state, item.replyTo)));
    }
    row.append(element('p', item.text), button('返信', () => {
      state.replyTo = item.id;
      byId('reply').querySelector('span').textContent = `${item.alias}への返信`;
      byId('reply').hidden = false;
      byId('message').focus();
    }));
    if (state.admin) row.append(button('固定', () => void pin(state, item.id)));
    list.append(row);
  }
  if (!shown.length) list.append(element('li', term ? '該当するメッセージがありません。' : 'メッセージはまだありません。'));
  messages.replaceChildren(list);
}

async function displayReplySource(state, id) {
  try {
    const snap = await state.fs.getDocFromServer(state.fs.doc(state.messageCollection, id));
    if (!stillOpen(state) || !snap.exists()) return;
    state.replies.set(id, snap.data());
    render(state);
  } catch (error) {
    handleError(state, error);
  }
}

function clearReply(state) {
  state.replyTo = null;
  byId('reply').querySelector('span').textContent = '';
  byId('reply').hidden = true;
}

function merge(state, snapshot) {
  for (const entry of snapshot.docs) {
    if (!entry.metadata.hasPendingWrites) state.records.set(entry.id, { id: entry.id, ...entry.data() });
  }
}

function serverSnapshot(state, snapshot) {
  if (!stillOpen(state)) return false;
  if (!snapshot.metadata.fromCache) return true;
  if (state.liveConfirmed) close('接続を確認できません。認証済み端末で再度開いてください。');
  return false;
}

function live(state) {
  if (!stillOpen(state) || document.hidden || state.listeners.length) return;
  const fs = state.fs;
  const query = fs.query(state.messageCollection, ...state.order, fs.limit(PAGE));
  state.listeners.push(fs.onSnapshot(query, { includeMetadataChanges: true }, snapshot => {
    if (!serverSnapshot(state, snapshot)) return;
    if (!state.liveConfirmed) {
      state.liveConfirmed = true;
      byId('access').hidden = true;
      byId('room').hidden = false;
      byId('admin').hidden = !state.admin;
    }
    merge(state, snapshot);
    if (!state.historyCursor && !state.historyDone) {
      state.historyCursor = snapshot.docs.at(-1);
      state.historyDone = snapshot.size < PAGE;
    }
    render(state);
  }, error => handleError(state, error)));
  state.listeners.push(fs.onSnapshot(state.receiptRef, { includeMetadataChanges: true }, snapshot => {
    if (!serverSnapshot(state, snapshot) || snapshot.metadata.hasPendingWrites) return;
    state.receipt = snapshot.data();
    render(state);
  }, error => handleError(state, error)));
  state.listeners.push(fs.onSnapshot(state.pinRef, { includeMetadataChanges: true }, snapshot => {
    if (!serverSnapshot(state, snapshot) || snapshot.metadata.hasPendingWrites) return;
    const id = snapshot.data()?.messageId || null;
    state.pinned = id;
    void showPin(state, id);
  }, error => handleError(state, error)));
}

async function showPin(state, id) {
  const section = byId('pinned');
  try {
    if (!id) { section.hidden = true; section.replaceChildren(); return; }
    const snap = await state.fs.getDocFromServer(state.fs.doc(state.messageCollection, id));
    if (!stillOpen(state) || state.pinned !== id || !snap.exists()) return;
    const item = snap.data();
    section.replaceChildren(element('strong', `固定メッセージ　${item.alias}`), element('p', item.text));
    if (state.admin) section.append(button('固定を解除', () => void pin(state, null)));
    section.hidden = false;
  } catch (error) {
    handleError(state, error);
  }
}

async function pin(state, id) {
  try {
    if (id) await state.fs.setDoc(state.pinRef, { messageId: id, updatedAt: state.fs.serverTimestamp() });
    else await state.fs.deleteDoc(state.pinRef);
  } catch (error) {
    handleError(state, error);
  }
}

async function history(state) {
  if (!state.historyCursor || state.historyDone || state.historyPending || state.records.size >= VIEW_LIMIT) return;
  state.historyPending = true;
  byId('older').disabled = true;
  try {
    const fs = state.fs;
    const page = await fs.getDocsFromServer(fs.query(state.messageCollection, ...state.order,
      fs.startAfter(state.historyCursor), fs.limit(Math.min(PAGE, VIEW_LIMIT - state.records.size))));
    if (!stillOpen(state)) return;
    merge(state, page);
    state.historyCursor = page.docs.at(-1);
    state.historyDone = page.size < PAGE;
    render(state);
  } catch (error) {
    handleError(state, error);
  } finally {
    state.historyPending = false;
  }
}

async function staffList(state) {
  const fs = state.fs;
  byId('more-staff').disabled = true;
  try {
    const directory = fs.collection(state.db, 'staff');
    const query = state.staffCursor
      ? fs.query(directory, fs.orderBy(fs.documentId()), fs.startAfter(state.staffCursor), fs.limit(PAGE))
      : fs.query(directory, fs.orderBy(fs.documentId()), fs.limit(PAGE));
    const page = await fs.getDocsFromServer(query);
    if (!stillOpen(state)) return;
    for (const staff of page.docs) {
      const entry = staff.data();
      const row = element('li');
      row.append(element('span', `${entry.alias}　${entry.active ? '有効' : '停止'}`));
      if (entry.role === 'member' && entry.active) row.append(button('利用停止', async event => {
        event.currentTarget.disabled = true;
        try {
          await fs.updateDoc(staff.ref, { active: false, epoch: entry.epoch + 1 });
          if (stillOpen(state)) resetStaff(state);
        } catch (error) { handleError(state, error); }
      }));
      byId('staff-list').append(row);
    }
    state.staffCursor = page.docs.at(-1);
    byId('more-staff').disabled = page.size < PAGE;
  } catch (error) {
    handleError(state, error);
  }
}

function resetStaff(state) {
  state.staffCursor = undefined;
  byId('staff-list').replaceChildren();
  void staffList(state);
}

async function connect() {
  if (!configure(settings.firebase) || opening || current) return;
  const stop = new AbortController();
  opening = stop;
  byId('connect').disabled = true;
  let state;
  try {
    const lease = await session('open', stop.signal);
    if (typeof lease.token !== 'string') throw new Error('invalid-session');
    const [core, firebaseAuth, fs] = await Promise.all(['app', 'auth', 'firestore']
      .map(name => import(`${SDK}/firebase-${name}.js`)));
    if (stop.signal.aborted) return;
    const app = core.initializeApp(settings.firebase, crypto.randomUUID());
    const auth = firebaseAuth.initializeAuth(app, { persistence: firebaseAuth.inMemoryPersistence });
    const db = fs.initializeFirestore(app, { localCache: fs.memoryLocalCache() });
    state = { core, app, firebaseAuth, auth, db, fs, stop, listeners: [], records: new Map(), replies: new Map() };
    state.user = (await firebaseAuth.signInWithCustomToken(auth, lease.token)).user;
    const profile = await fs.getDocFromServer(fs.doc(db, 'staff', state.user.uid));
    if (!profile.exists() || !profile.data().active || stop.signal.aborted || document.hidden) throw new Error('profile-unavailable');
    const room = fs.doc(db, 'rooms', 'company');
    state.alias = profile.data().alias;
    state.admin = profile.data().role === 'admin';
    state.messageCollection = fs.collection(room, 'messages');
    state.receiptRef = fs.doc(room, 'readReceipts', state.user.uid);
    state.pinRef = fs.doc(room, 'settings', 'pin');
    state.order = [fs.orderBy('createdAt', 'desc'), fs.orderBy(fs.documentId(), 'desc')];
    current = state;
    state.nextTouch = Date.now() + 60_000;
    expire(state, lease);
    byId('access-status').textContent = '認可と最新の発言を確認しています。';
    live(state);
  } catch {
    if (opening === stop) close('チャットを開けません。職員認証と接続設定を確認してください。');
    if (state && state !== current) await release(state);
  } finally {
    if (opening === stop) opening = undefined;
  }
}

function activity(event) {
  const state = current;
  if (!event.isTrusted || !state || Date.now() < state.nextTouch) return;
  state.nextTouch = Date.now() + 60_000;
  void session('touch', state.stop.signal, state.lease.sessionId).then(lease => {
    if (!stillOpen(state)) return;
    if (lease.absoluteExpiresAt !== state.lease.absoluteExpiresAt) {
      close('端末の認証状態が変わりました。再度チャットを開いてください。');
      return;
    }
    expire(state, lease);
  }, () => {
    if (stillOpen(state)) close('職員認証を確認できません。再度チャットを開いてください。');
  });
}

byId('connect').disabled = !configure(settings.firebase);
byId('access-status').textContent = configure(settings.firebase)
  ? '職員認証済みのセッションを確認します。'
  : 'チャットは準備中です。職員認証と接続設定が必要です。';
byId('connect').addEventListener('click', () => void connect());
byId('close').addEventListener('click', () => close());
byId('search').addEventListener('input', () => { if (current) render(current); });
byId('cancel-reply').addEventListener('click', () => { if (current) clearReply(current); });
byId('older').addEventListener('click', () => { if (current) void history(current); });
byId('mark').addEventListener('click', async () => {
  const state = current;
  if (!state?.newest) return;
  try {
    await state.fs.setDoc(state.receiptRef, { messageId: state.newest.id, readAt: state.newest.createdAt });
  } catch (error) { handleError(state, error); }
});
byId('more-staff').addEventListener('click', () => { if (current?.admin) void staffList(current); });
byId('staff-form').addEventListener('submit', async event => {
  event.preventDefault();
  const state = current;
  if (!state?.admin) return;
  const form = event.currentTarget;
  const fields = new FormData(form);
  const uid = fields.get('uid').trim();
  const alias = fields.get('alias').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || !alias) return;
  try {
    const fs = state.fs;
    const google = await fs.getDocFromServer(fs.doc(state.db, 'verifiedGoogle', uid));
    if (!stillOpen(state)) return;
    if (!google.exists()) { status.textContent = '本人確認済みの職員IDを入力してください。'; return; }
    await fs.setDoc(fs.doc(state.db, 'staff', uid), { alias, active: true, role: 'member', googleSub: google.data().googleSub, epoch: 1 });
    if (!stillOpen(state)) return;
    form.reset();
    resetStaff(state);
  } catch (error) { handleError(state, error); }
});
composer.addEventListener('submit', async event => {
  event.preventDefault();
  const state = current;
  const field = byId('message');
  const text = field.value.trim();
  if (!state || !text || state.sending) return;
  state.sending = true;
  try {
    await state.fs.addDoc(state.messageCollection, { senderUid: state.user.uid, alias: state.alias,
      text, replyTo: state.replyTo ?? null, createdAt: state.fs.serverTimestamp() });
    if (field.value.trim() === text && stillOpen(state)) {
      field.value = '';
      clearReply(state);
    }
  } catch (error) { handleError(state, error); }
  finally { state.sending = false; }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden && (current || opening)) close('画面が切り替わったため、チャットを閉じました。');
});
for (const event of ['pointerdown', 'keydown', 'input']) document.addEventListener(event, activity, true);
window.addEventListener('offline', () => { if (current || opening) close('オフラインになったため、チャットを閉じました。'); });
window.addEventListener('pagehide', () => { if (current || opening) close(); });
window.addEventListener('report-drive-lock', () => { if (current || opening) close(); });


