'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function subscribeOnline(cb: () => void) {
  window.addEventListener('online', cb);
  window.addEventListener('offline', cb);
  return () => {
    window.removeEventListener('online', cb);
    window.removeEventListener('offline', cb);
  };
}

export function useOnlineStatus() {
  return useSyncExternalStore(
    subscribeOnline,
    () => (typeof navigator !== 'undefined' ? navigator.onLine : true),
    () => true
  );
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const t = setTimeout(() => {
      const ua = navigator.userAgent;
      const ios = /iPad|iPhone|iPod/.test(ua) && !(window as unknown as { MSStream?: unknown }).MSStream;
      setIsIOS(ios);
      const standalone =
        window.matchMedia('(display-mode: standalone)').matches ||
        (navigator as unknown as { standalone?: boolean }).standalone === true;
      setIsInstalled(standalone);
    }, 0);

    const handler = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    const installedHandler = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handler);
    window.addEventListener('appinstalled', installedHandler);

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
    }

    return () => {
      clearTimeout(t);
      window.removeEventListener('beforeinstallprompt', handler);
      window.removeEventListener('appinstalled', installedHandler);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const choice = await deferredPrompt.userChoice;
      setDeferredPrompt(null);
      if (choice.outcome === 'accepted') setIsInstalled(true);
      return 'prompted';
    }
    if (isIOS && !isInstalled) {
      setShowIOSGuide(true);
      return 'ios-guide';
    }
    setShowIOSGuide(true);
    return 'manual-guide';
  }, [deferredPrompt, isIOS, isInstalled]);

  return {
    canPrompt: Boolean(deferredPrompt),
    isInstalled,
    isIOS,
    showIOSGuide,
    setShowIOSGuide,
    promptInstall,
  };
}

const VAPID_STORAGE_KEY = 'cx_vapid_public_key_v1';

function readStoredVapidKey(): string | null {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(VAPID_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeStoredVapidKey(key: string) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(VAPID_STORAGE_KEY, key);
  } catch {
    // ignore storage limits
  }
}

function applicationServerKeyMatches(
  sub: PushSubscription,
  expectedKeyBytes: Uint8Array<ArrayBuffer>,
  expectedPublicKey?: string
): boolean {
  try {
    const existing = sub.options?.applicationServerKey;
    if (existing) {
      const view = new Uint8Array(existing);
      if (view.length !== expectedKeyBytes.length) return false;
      for (let i = 0; i < view.length; i++) {
        if (view[i] !== expectedKeyBytes[i]) return false;
      }
      return true;
    }
    const storedKey = readStoredVapidKey();
    if (expectedPublicKey && storedKey && storedKey !== expectedPublicKey) {
      return false;
    }
    return true;
  } catch {
    return true;
  }
}

async function replaceMismatchedPushSub(
  reg: ServiceWorkerRegistration,
  sub: PushSubscription,
  expectedKeyBytes: Uint8Array<ArrayBuffer>,
  userId?: string
): Promise<{ sub: PushSubscription; previousEndpoint: string }> {
  const previousEndpoint = sub.endpoint;
  await fetch('/api/push', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, endpoint: previousEndpoint }),
  }).catch(() => undefined);
  await sub.unsubscribe().catch(() => undefined);
  const nextSub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: expectedKeyBytes,
  });
  return { sub: nextSub, previousEndpoint };
}

export async function subscribeWebPush(userId?: string): Promise<{ ok: boolean; error?: string }> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return { ok: false, error: 'Browser does not support Web Push' };
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    return { ok: false, error: 'Notification permission was not granted' };
  }

  const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  await navigator.serviceWorker.ready;

  const keyRes = await fetch('/api/push', { cache: 'no-store' });
  const keyJson = await keyRes.json();
  if (!keyJson.ok || !keyJson.publicKey) {
    return { ok: false, error: 'Unable to retrieve public VAPID key' };
  }
  if (keyJson.keyPairMismatch) {
    return { ok: false, error: 'Server VAPID public/private keys do not match — update env vars first' };
  }
  const expectedKeyBytes = urlBase64ToUint8Array(keyJson.publicKey);

  let sub = await reg.pushManager.getSubscription();
  let previousEndpoint: string | undefined;
  if (sub && !applicationServerKeyMatches(sub, expectedKeyBytes, keyJson.publicKey)) {
    const replaced = await replaceMismatchedPushSub(reg, sub, expectedKeyBytes, userId);
    sub = replaced.sub;
    previousEndpoint = replaced.previousEndpoint;
  }
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: expectedKeyBytes,
    });
  }

  const saveRes = await fetch('/api/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId, subscription: sub.toJSON(), previousEndpoint }),
  });
  const saveJson = await saveRes.json();
  if (!saveJson.ok) {
    return { ok: false, error: saveJson.error || 'Failed to save push subscription on server' };
  }
  writeStoredVapidKey(keyJson.publicKey);
  return { ok: true };
}

export async function syncExistingWebPushSubscription(userId?: string): Promise<boolean> {
  if (
    typeof window === 'undefined' ||
    !('serviceWorker' in navigator) ||
    !('PushManager' in window) ||
    typeof Notification === 'undefined' ||
    Notification.permission !== 'granted'
  ) {
    return false;
  }
  try {
    const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) return false;

    const keyRes = await fetch('/api/push', { cache: 'no-store' });
    const keyJson = await keyRes.json().catch(() => null);
    let previousEndpoint: string | undefined;
    if (keyJson?.ok && keyJson?.publicKey && !keyJson?.keyPairMismatch) {
      const expectedKeyBytes = urlBase64ToUint8Array(keyJson.publicKey);
      if (!applicationServerKeyMatches(sub, expectedKeyBytes, keyJson.publicKey)) {
        const replaced = await replaceMismatchedPushSub(reg, sub, expectedKeyBytes, userId);
        sub = replaced.sub;
        previousEndpoint = replaced.previousEndpoint;
      }
    }

    const saveRes = await fetch('/api/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, subscription: sub.toJSON(), previousEndpoint }),
    });
    const saveJson = await saveRes.json().catch(() => null);
    if (saveJson?.ok && keyJson?.publicKey) {
      writeStoredVapidKey(keyJson.publicKey);
    }
    return Boolean(saveJson?.ok);
  } catch {
    return checkWebPushSubscribed();
  }
}

export async function checkWebPushSubscribed(): Promise<boolean> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return false;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration('/');
    if (!reg) return false;
    const sub = await reg.pushManager.getSubscription();
    return Boolean(sub);
  } catch {
    return false;
  }
}

export async function unsubscribeWebPush(): Promise<void> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return;
  const reg = await navigator.serviceWorker.getRegistration('/');
  const sub = await reg?.pushManager.getSubscription();
  if (sub) {
    await fetch('/api/push', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: sub.endpoint }),
    }).catch(() => undefined);
    await sub.unsubscribe();
  }
}
