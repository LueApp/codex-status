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
  const tracker = useRef(new TaskNotificationTracker());
  const delivered = useRef(new Set<Notification>());
  const supported = typeof Notification !== 'undefined' && window.isSecureContext;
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
    if (!enabled || !supported || Notification.permission !== 'granted') return;
    for (const task of tasks) {
      try {
        const notification = new Notification('Codex Status', {
          body: notificationText(task),
          tag: `codex-status:${task.collectorId}:${task.id}`,
        });
        delivered.current.add(notification);
        notification.onclose = () => delivered.current.delete(notification);
        notification.onclick = () => {
          window.focus();
          onOpen(task.id);
          notification.close();
        };
        notification.onerror = () =>
          setError(
            'Notification delivery failed. Check browser and desktop notification settings.',
          );
      } catch {
        setError('Notification delivery failed. Check browser and desktop notification settings.');
      }
    }
  }, [snapshot, enabled, supported, onOpen]);
  const toggle = async () => {
    setError('');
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
      {(!supported || error) && (
        <small role="status">
          {error || 'Desktop notifications require a supported browser on HTTPS or localhost.'}
        </small>
      )}
    </div>
  );
}
