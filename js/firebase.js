// Firebase Modular SDK pinned to exact version 10.14.1 (static ESM CDN imports do not support <script integrity> universally across browsers)
import {
  initializeApp,
  deleteApp
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
  setPersistence,
  inMemoryPersistence,
  signOut,
  onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getDatabase,
  ref,
  onValue,
  get,
  set,
  push,
  update,
  remove,
  runTransaction,
  query,
  orderByChild,
  limitToLast
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-database.js";

// ==================== 1. FIREBASE INIT ====================
const firebaseConfig = {
  apiKey: "AIzaSyA-p0t3-CQflp79SqIkZLN1re6Sj5cCvoQ",
  authDomain: "event-rundown-live.firebaseapp.com",
  databaseURL: "https://event-rundown-live-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "event-rundown-live",
  storageBucket: "event-rundown-live.firebasestorage.app",
  messagingSenderId: "1031310238109",
  appId: "1:1031310238109:web:4ce4c99b7be9549e020f74",
  measurementId: "G-Q9QT66XC7B"
};

// Clear stale RTDB WebSocket failure flag so every page load starts fast via WebSocket
// (if a network genuinely blocks WebSockets, RTDB still falls back cleanly to Long-Polling)
try {
  localStorage.removeItem('firebase:previous_websocket_failure');
} catch (_) {}

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

export {
  firebaseConfig,
  app,
  auth,
  db,
  initializeApp,
  deleteApp,
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  EmailAuthProvider,
  reauthenticateWithCredential,
  updatePassword,
  setPersistence,
  inMemoryPersistence,
  signOut,
  onAuthStateChanged,
  ref,
  onValue,
  get,
  set,
  push,
  update,
  remove,
  runTransaction,
  query,
  orderByChild,
  limitToLast
};
