package com.dexterous.flutterlocalnotifications;

import android.app.KeyguardManager;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;

import androidx.annotation.Keep;
import androidx.annotation.Nullable;
import androidx.annotation.VisibleForTesting;
import androidx.core.app.NotificationManagerCompat;

import com.dexterous.flutterlocalnotifications.isolate.IsolatePreferences;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

import io.flutter.FlutterInjector;
import io.flutter.embedding.engine.FlutterEngine;
import io.flutter.embedding.engine.dart.DartExecutor;
import io.flutter.embedding.engine.loader.FlutterLoader;
import io.flutter.plugin.common.EventChannel;
import io.flutter.plugin.common.EventChannel.EventSink;
import io.flutter.plugin.common.EventChannel.StreamHandler;
import io.flutter.view.FlutterCallbackInformation;

public class ActionBroadcastReceiver extends BroadcastReceiver {
  public static final String ACTION_TAPPED =
      "com.dexterous.flutterlocalnotifications.ActionBroadcastReceiver.ACTION_TAPPED";
  private static final String TAG = "ActionBroadcastReceiver";
  @Nullable private static ActionEventSink actionEventSink;
  @Nullable private static FlutterEngine engine;
  IsolatePreferences preferences;

  // WEB-TERMINAL PATCH (#1026): set on the intent of a button that needs the phone unlocked.
  static final String AUTHENTICATION_REQUIRED = "authenticationRequired";
  // WEB-TERMINAL PATCH (#1026): how long a press keeps the process awake when Dart never says it is done.
  private static final long HOLD_MS = 9000;
  private static final Map<String, ArrayDeque<PendingResult>> held = new HashMap<>();
  // WEB-TERMINAL PATCH (#1026): the unlock the shade asked for may still be settling when the press
  // arrives, so a locked phone is asked again for a while. A press that stays locked is handed on
  // under this prefix on its action id, for the app to say nothing was sent.
  static final String LOCKED_PREFIX = "locked:";
  private static final long UNLOCK_WAIT_MS = 2000;
  private static final long UNLOCK_POLL_MS = 150;

  @VisibleForTesting
  ActionBroadcastReceiver(IsolatePreferences preferences) {
    this.preferences = preferences;
  }

  @Keep
  public ActionBroadcastReceiver() {}

  @Override
  public void onReceive(Context context, Intent intent) {
    if (!ACTION_TAPPED.equalsIgnoreCase(intent.getAction())) {
      return;
    }

    // WEB-TERMINAL PATCH (#1026): asked once, and only here; the press is finished later.
    final PendingResult result = goAsync();

    // WEB-TERMINAL PATCH (#1026): a watch or a notification listener can fire the button without
    // the unlock the phone's own shade asks for. Such a press never counts as an answer.
    if (intent.getBooleanExtra(AUTHENTICATION_REQUIRED, false) && isLocked(context)) {
      awaitUnlock(
          context.getApplicationContext(), intent, result, UNLOCK_WAIT_MS / UNLOCK_POLL_MS);
      return;
    }

    deliver(context, intent, result, false);
  }

  // WEB-TERMINAL PATCH (#1026)
  private void awaitUnlock(
      Context context, Intent intent, @Nullable PendingResult result, long tries) {
    new Handler(Looper.getMainLooper())
        .postDelayed(
            () -> {
              final boolean locked = isLocked(context);
              if (locked && tries > 1) {
                awaitUnlock(context, intent, result, tries - 1);
              } else {
                deliver(context, intent, result, locked);
              }
            },
            UNLOCK_POLL_MS);
  }

  private void deliver(
      Context context, Intent intent, @Nullable PendingResult result, boolean locked) {
    preferences = preferences == null ? new IsolatePreferences(context) : preferences;

    final Map<String, Object> action =
        FlutterLocalNotificationsPlugin.extractNotificationResponseMap(intent);
    // WEB-TERMINAL PATCH (#1026)
    if (locked) {
      action.put(
          FlutterLocalNotificationsPlugin.ACTION_ID,
          LOCKED_PREFIX + action.get(FlutterLocalNotificationsPlugin.ACTION_ID));
    }

    if (!locked
        && intent.getBooleanExtra(FlutterLocalNotificationsPlugin.CANCEL_NOTIFICATION, false)) {
      int notificationId = (int) action.get(FlutterLocalNotificationsPlugin.NOTIFICATION_ID);
      Object tag = action.get(FlutterLocalNotificationsPlugin.NOTIFICATION_TAG);

      if (tag instanceof String) {
        NotificationManagerCompat.from(context).cancel((String) tag, notificationId);
      } else {
        NotificationManagerCompat.from(context).cancel(notificationId);
      }
    }

    if (actionEventSink == null) {
      actionEventSink = new ActionEventSink();
    }
    actionEventSink.addItem(action);

    hold(
        result,
        action.get(FlutterLocalNotificationsPlugin.NOTIFICATION_ID),
        action.get(FlutterLocalNotificationsPlugin.ACTION_ID));
    startEngine(context);
  }

  // WEB-TERMINAL PATCH (#1026)
  private static boolean isLocked(Context context) {
    final KeyguardManager keyguard =
        (KeyguardManager) context.getSystemService(Context.KEYGUARD_SERVICE);
    return keyguard == null || keyguard.isDeviceLocked();
  }

  // WEB-TERMINAL PATCH (#1026): a receiver that returns leaves an app that was not running free to
  // be frozen or killed, halfway through what the press asked for. One hold per press: a second
  // press of the same button is done at once, ends one hold, and the process stays held by the other.
  private void hold(
      @Nullable PendingResult result, @Nullable Object id, @Nullable Object actionId) {
    if (result == null) {
      return;
    }
    final String key = id + "/" + actionId;
    ArrayDeque<PendingResult> presses = held.get(key);
    if (presses == null) {
      presses = new ArrayDeque<>();
      held.put(key, presses);
    }
    presses.add(result);
    new Handler(Looper.getMainLooper()).postDelayed(() -> release(key, result), HOLD_MS);
  }

  // WEB-TERMINAL PATCH (#1026): Dart is done with one press of this button.
  static void finish(@Nullable Object id, @Nullable Object actionId) {
    final String key = id + "/" + actionId;
    final ArrayDeque<PendingResult> presses = held.get(key);
    if (presses != null) {
      release(key, presses.peek());
    }
  }

  // WEB-TERMINAL PATCH (#1026)
  private static void release(String key, @Nullable PendingResult result) {
    final ArrayDeque<PendingResult> presses = held.get(key);
    if (presses == null || result == null || !presses.remove(result)) {
      return;
    }
    if (presses.isEmpty()) {
      held.remove(key);
    }
    result.finish();
  }

  private void startEngine(Context context) {
    if (engine != null) {
      Log.e(TAG, "Engine is already initialised");
      return;
    }

    FlutterInjector injector = FlutterInjector.instance();
    FlutterLoader loader = injector.flutterLoader();

    loader.startInitialization(context);
    loader.ensureInitializationComplete(context, null);

    engine = new FlutterEngine(context);

    /// This lookup needs to be done after creating an instance of `FlutterEngine` or lookup may
    // fail
    FlutterCallbackInformation dispatcherHandle = preferences.lookupDispatcherHandle();
    if (dispatcherHandle == null) {
      Log.w(TAG, "Callback information could not be retrieved");
      return;
    }

    DartExecutor dartExecutor = engine.getDartExecutor();

    initializeEventChannel(dartExecutor);

    String dartBundlePath = loader.findAppBundlePath();
    dartExecutor.executeDartCallback(
        new DartExecutor.DartCallback(context.getAssets(), dartBundlePath, dispatcherHandle));
  }

  private void initializeEventChannel(DartExecutor dartExecutor) {
    EventChannel channel =
        new EventChannel(
            dartExecutor.getBinaryMessenger(), "dexterous.com/flutter/local_notifications/actions");
    channel.setStreamHandler(actionEventSink);
  }

  private static class ActionEventSink implements StreamHandler {

    final List<Map<String, Object>> cache = new ArrayList<>();

    @Nullable private EventSink eventSink;

    public void addItem(Map<String, Object> item) {
      if (eventSink != null) {
        eventSink.success(item);
      } else {
        cache.add(item);
      }
    }

    @Override
    public void onListen(Object arguments, EventSink events) {
      for (Map<String, Object> item : cache) {
        events.success(item);
      }

      cache.clear();
      eventSink = events;
    }

    @Override
    public void onCancel(Object arguments) {
      eventSink = null;
    }
  }
}
