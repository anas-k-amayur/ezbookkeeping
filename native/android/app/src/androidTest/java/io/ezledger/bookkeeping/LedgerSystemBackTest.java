package io.ezledger.bookkeeping;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.app.Instrumentation;
import android.os.ParcelFileDescriptor;
import android.os.SystemClock;
import android.util.DisplayMetrics;
import android.view.KeyEvent;
import androidx.lifecycle.Lifecycle;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.platform.app.InstrumentationRegistry;
import java.io.InputStream;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class LedgerSystemBackTest {
    @Test
    public void sendsSystemBackToThePageWithoutFinishingTheActivity() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            waitForEmbeddedApp(scenario);
            assertEquals("true", evaluateJavascript(scenario,
                "(function() {"
                    + "window.ledgerBackTestEvents = 0;"
                    + "document.addEventListener('ledger-system-back', function() { window.ledgerBackTestEvents++; });"
                    + "return true;"
                    + "})()"));

            sendSystemBack(scenario);

            assertEquals("The page must receive exactly one Back event", "1",
                awaitJavascript(scenario, "window.ledgerBackTestEvents", "1"));
            assertEquals(Lifecycle.State.RESUMED, scenario.getState());
        }
    }

    @Test
    public void returnsToThePreviousFramework7Page() throws Exception {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            waitForEmbeddedApp(scenario);
            assertEquals("true", evaluateJavascript(scenario, """
                (function() {
                    const root = document.getElementById('framework7-root');
                    const app = root.f7;
                    const view = document.createElement('div');
                    view.className = 'view';
                    view.innerHTML = '<div class="page" data-name="ledger-test-root"></div>';
                    root.appendChild(view);
                    const routes = [
                        { path: '/ledger-test-root/', content: '<div class="page" data-name="ledger-test-root"></div>' },
                        { path: '/ledger-test-detail/', content: '<div class="page" data-name="ledger-test-detail"></div>' }
                    ];
                    const router = app.views.create(view, {
                        main: true, url: '/ledger-test-root/', browserHistory: false, animate: false,
                        iosSwipeBack: false, mdSwipeBack: false, routes
                    }).router;
                    window.ledgerBackTestRouter = router;
                    router.navigate('/ledger-test-detail/');
                    return true;
                })()
                """));

            assertEquals("The nested route must be open", "true", awaitJavascript(scenario,
                "ledgerBackTestRouter.currentRoute.path === '/ledger-test-detail/' && ledgerBackTestRouter.history.length === 2",
                "true"));
            sendSystemBack(scenario);
            assertEquals("Back should return to the previous route", "true", awaitJavascript(scenario,
                "ledgerBackTestRouter.currentRoute.path === '/ledger-test-root/' && ledgerBackTestRouter.history.length === 1",
                "true"));
            assertEquals(Lifecycle.State.RESUMED, scenario.getState());
        }
    }

    private static void waitForEmbeddedApp(ActivityScenario<MainActivity> scenario) throws Exception {
        assertEquals("The embedded app must be loaded", "true", awaitJavascript(
            scenario,
            "location.origin === 'https://localhost' && !!document.getElementById('framework7-root')?.f7?.initialized",
            "true"
        ));
    }

    private static void sendSystemBack(ActivityScenario<MainActivity> scenario) throws Exception {
        Instrumentation instrumentation = InstrumentationRegistry.getInstrumentation();
        if (!Boolean.parseBoolean(InstrumentationRegistry.getArguments().getString("edgeSwipe"))) {
            instrumentation.sendKeyDownUpSync(KeyEvent.KEYCODE_BACK);
            return;
        }

        instrumentation.waitForIdleSync();
        assertTrue("The activity window must be focused before swiping", waitForFocusedWindow(scenario));
        DisplayMetrics display = instrumentation.getTargetContext().getResources().getDisplayMetrics();
        int startX = Math.max(2, Math.round(4 * display.density));
        int y = display.heightPixels / 2;
        String swipe = "input swipe " + startX + " " + y + " " + display.widthPixels / 2 + " " + y + " 250";
        ParcelFileDescriptor descriptor = instrumentation.getUiAutomation().executeShellCommand(swipe);
        try (InputStream output = new ParcelFileDescriptor.AutoCloseInputStream(descriptor)) {
            byte[] buffer = new byte[256];
            while (output.read(buffer) != -1) {
                // Wait until the emulator has finished injecting the gesture.
            }
        }
    }

    private static boolean waitForFocusedWindow(ActivityScenario<MainActivity> scenario) {
        long deadline = SystemClock.elapsedRealtime() + TimeUnit.SECONDS.toMillis(10);
        long focusedSince = 0;
        AtomicBoolean focused = new AtomicBoolean();
        do {
            scenario.onActivity(activity -> focused.set(
                activity.hasWindowFocus() && activity.getBridge().getWebView().isShown()
            ));
            long now = SystemClock.elapsedRealtime();
            if (!focused.get()) {
                focusedSince = 0;
            } else if (focusedSince == 0) {
                focusedSince = now;
            } else if (now - focusedSince >= 350) {
                return true;
            }
            SystemClock.sleep(50);
        } while (SystemClock.elapsedRealtime() < deadline);
        return false;
    }

    private static String awaitJavascript(ActivityScenario<MainActivity> scenario, String script, String expected)
        throws Exception {
        long deadline = SystemClock.elapsedRealtime() + TimeUnit.SECONDS.toMillis(10);
        String result;
        do {
            result = evaluateJavascript(scenario, script);
            if (expected.equals(result)) {
                return result;
            }
            SystemClock.sleep(50);
        } while (SystemClock.elapsedRealtime() < deadline);
        return result;
    }

    private static String evaluateJavascript(ActivityScenario<MainActivity> scenario, String script) throws Exception {
        CompletableFuture<String> result = new CompletableFuture<>();
        scenario.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, result::complete));
        return result.get(5, TimeUnit.SECONDS);
    }
}
