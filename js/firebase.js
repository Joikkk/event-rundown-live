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
// Master UID has unrestricted full control across all modules & Account Management
const MASTER_UID = '8lGmncYXOmPghg1bO1neGUn51IM2';

// Legacy primary admin UID (had adminSecrets access before Account Management)
const PRIMARY_LEGACY_ADMIN_UID = 'mVgLQUPGr3dIDaD79y9yjRSUR4q2';

// Existing legacy admin UIDs (kept for seamless backward compatibility with Firebase Rules)
const LEGACY_ADMIN_UIDS = [
  'mVgLQUPGr3dIDaD79y9yjRSUR4q2',
  'rHKvYGdKw6RghtgYocwRizkKWCb2',
  'Xven0pVDIVYzkgAbpj564T1vzi22'
];

// Known legacy accounts metadata so Master can sync them to /userAccounts with 1 click
const LEGACY_KNOWN_ACCOUNTS = [
  {
    uid: 'mVgLQUPGr3dIDaD79y9yjRSUR4q2',
    email: 'admin@gmail.com',
    defaultLabel: 'Admin Utama',
    hasSecrets: true
  },
  {
    uid: 'rHKvYGdKw6RghtgYocwRizkKWCb2',
    email: 'baron@ketua.com',
    defaultLabel: 'Ketua',
    hasSecrets: false
  },
  {
    uid: 'Xven0pVDIVYzkgAbpj564T1vzi22',
    email: 'akunbersama@gmail.com',
    defaultLabel: 'Admin Bersama',
    hasSecrets: false
  }
];

const ADMIN_UIDS = [MASTER_UID, ...LEGACY_ADMIN_UIDS];

const firebaseConfig = {
  apiKey: "AIzaSyCZbJfDjr4VuoMiG7d0TS6n3tKKahsOO1E",
  authDomain: "dummy-camvis.firebaseapp.com",
  databaseURL: "https://dummy-camvis-default-rtdb.asia-southeast1.firebasedatabase.app",
  projectId: "dummy-camvis",
  storageBucket: "dummy-camvis.firebasestorage.app",
  messagingSenderId: "260691098997",
  appId: "1:260691098997:web:7594555c65d90f7455e73c",
  measurementId: "G-F13LPPY1XK"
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
  MASTER_UID,
  PRIMARY_LEGACY_ADMIN_UID,
  LEGACY_ADMIN_UIDS,
  LEGACY_KNOWN_ACCOUNTS,
  ADMIN_UIDS,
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
