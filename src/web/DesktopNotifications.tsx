import { useEffect, useRef, useState } from 'react';
import type { Snapshot } from '../shared/events.js';
import {
  TaskNotificationTracker,
  notificationPreferenceKey,
  notificationsEnabled,
  notificationText,
} from './task-notifications.js';

export function DesktopNotifications({
  snapshot,
  onOpen,
  onEnabledChange,
}: {
  snapshot: Snapshot | null;
  onOpen: (id: string) => void;
  onEnabledChange: (enabled: boolean) => void;
}) {
  const [enabled, setEnabled] = useState(notificationsEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [delivery, setDelivery] = useState('');
  const tracker = useRef(new TaskNotificationTracker());
  const delivered = useRef(new Set<Notification>());
  const supported = typeof Notification !== 'undefined' && window.isSecureContext;
  const sendNotification = (body: string, tag: string, onClick?: () => void) => {
    setDelivery('');
    try {
      const notification = new Notification('Codex Status', { body, tag });
      delivered.current.add(notification);
      notification.onclose = () => delivered.current.delete(notification);
      notification.onshow = () => setDelivery('Notification sent to your desktop.');
      notification.onclick = () => {
        window.focus();
        onClick?.();
        notification.close();
      };
      notification.onerror = () => {
        setDelivery('');
        setError('Notification delivery failed. Check browser and desktop notification settings.');
      };
      setDelivery(
        'Notification requested. If no pop-up appears, check browser notifications and Do Not Disturb.',
      );
    } catch {
      setError('Notification delivery failed. Check browser and desktop notification settings.');
    }
  };
  useEffect(() => {
    const notifications = delivered.current;
    return () => {
      for (const notification of notifications) notification.close();
      notifications.clear();
    };
  }, []);
  useEffect(() => {
    onEnabledChange(enabled);
  }, [enabled, onEnabledChange]);
  useEffect(() => {
    if (!snapshot) return;
    const tasks = tracker.current.update(snapshot);
    if (!enabled || !supported) return;
    if (Notification.permission !== 'granted') {
      setEnabled(false);
      setError(
        'Notifications are blocked. Allow notifications for this site in your browser settings.',
      );
      return;
    }
    for (const task of tasks) {
      sendNotification(notificationText(task), `codex-status:${task.collectorId}:${task.id}`, () =>
        onOpen(task.id),
      );
    }
  }, [snapshot, enabled, supported, onOpen]);
  const toggle = async () => {
    setError('');
    setDelivery('');
    setBusy(true);
    try {
      const next =
        !enabled &&
        (Notification.permission === 'granted' ||
          (await Notification.requestPermission()) === 'granted');
      if (!enabled && !next)
        setError(
          'Notifications are blocked. Allow notifications for this site in your browser settings.',
        );
      setEnabled(next);
      try {
        localStorage.setItem(notificationPreferenceKey, next ? '1' : '0');
      } catch {
        /* Optional. */
      }
    } catch {
      setError('This browser could not enable desktop notifications.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="desktop-notifications">
      <button
        type="button"
        onClick={toggle}
        disabled={!supported || busy}
        aria-pressed={enabled}
        title="Notify when a task ends, stops, fails, or is interrupted. Keep this dashboard tab open."
      >
        {busy ? 'Enabling notifications…' : `Desktop notifications: ${enabled ? 'On' : 'Off'}`}
      </button>
      {enabled && supported && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setError('');
            if (Notification.permission !== 'granted') {
              setEnabled(false);
              setError(
                'Notifications are blocked. Allow notifications for this site in your browser settings.',
              );
              return;
            }
            sendNotification(
              'Test notification · task alerts are enabled. Keep this dashboard tab open.',
              'codex-status:test',
            );
          }}
        >
          Send test notification
        </button>
      )}
      {(!supported || error) && (
        <small role="status">
          {error || 'Desktop notifications require a supported browser on HTTPS or localhost.'}
        </small>
      )}
      {supported && !error && (
        <small aria-live="polite">
          {delivery ||
            (enabled
              ? 'Keep this tab open for task alerts. Send a test to check desktop delivery.'
              : 'Enable desktop notifications to be alerted when tasks end.')}
        </small>
      )}
    </div>
  );
}
