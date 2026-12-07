package io.ezledger.bookkeeping;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyStore;
import java.util.Arrays;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import org.json.JSONException;

@CapacitorPlugin(name = "LedgerConnection")
public final class LedgerConnectionPlugin extends Plugin {
    private static final Pattern LINK = Pattern.compile(
        "(https://script\\.google\\.com/macros/s/[A-Za-z0-9_-]{1,256}/exec)#([A-Za-z0-9_-]{43})"
    );
    private static final String KEY_ALIAS = "ezbookkeeping.ledger.connection.v1";
    private static final String PREFS = "protected_ledger_connection";
    private static final String ENTRY = "connection";
    private static final int IV_LENGTH = 12;
    private static final int MAX_RESPONSE = 32 * 1024 * 1024;
    private static final String INVALID_LINK = "Paste the complete connection link from the spreadsheet owner.";
    private static final String UNAVAILABLE = "Could not reach Google Apps Script. Check your internet connection and try again.";
    private static final String SIGN_IN = "Google requires sign-in for this deployment. The owner must deploy as themselves with access set to Anyone. If Anyone is unavailable, the Google account blocks this setup.";
    private static final String STORAGE_ERROR = "Could not use Android Keystore for the connection. Open Change Connection and enter the link again.";

    // Capacitor dispatches every plugin method on one thread. Keep network waits off that thread.
    private final ExecutorService connectionWorker = Executors.newSingleThreadExecutor();

    private void runConnectionCall(PluginCall call, Runnable operation) {
        try {
            connectionWorker.execute(operation);
        } catch (RejectedExecutionException error) {
            call.reject(UNAVAILABLE);
        }
    }

    @Override
    protected void handleOnDestroy() {
        connectionWorker.shutdownNow();
        super.handleOnDestroy();
    }

    @PluginMethod
    public void configure(PluginCall call) {
        String link = call.getString("link", "").trim();
        Connection connection;
        try {
            connection = parseLink(link);
        } catch (IllegalArgumentException error) {
            call.reject(INVALID_LINK);
            return;
        }
        runConnectionCall(call, () -> {
            try {
                JSObject response = rpc(connection, new JSObject().put("action", "read"));
                if (response.optBoolean("ok", false)) {
                    saveConnection(link);
                }
                call.resolve(response);
            } catch (GeneralSecurityException error) {
                call.reject(STORAGE_ERROR);
            } catch (IOException error) {
                call.reject(UNAVAILABLE);
            } catch (ResponseError error) {
                call.reject(error.getMessage());
            }
        });
    }

    @PluginMethod
    public void status(PluginCall call) {
        runConnectionCall(call, () -> {
            try {
                Connection connection = loadConnection();
                JSObject result = new JSObject().put("configured", connection != null);
                if (connection != null) {
                    result.put("deployment", connection.deployment);
                }
                call.resolve(result);
            } catch (GeneralSecurityException error) {
                call.reject(STORAGE_ERROR);
            }
        });
    }

    @PluginMethod
    public void request(PluginCall call) {
        JSObject request = call.getObject("request");
        String deployment = call.getString("deployment");
        if (request == null) {
            call.reject("The ledger request is missing.");
            return;
        }
        runConnectionCall(call, () -> {
            try {
                Connection connection = loadConnection();
                if (connection == null) {
                    call.reject("Enter a connection link to use the ledger.");
                    return;
                }
                if (!connection.deployment.equals(deployment)) {
                    call.reject("The ledger connection changed. Reopen the app to use the current connection.");
                    return;
                }
                call.resolve(rpc(connection, request));
            } catch (GeneralSecurityException error) {
                call.reject(STORAGE_ERROR);
            } catch (IOException error) {
                call.reject(UNAVAILABLE);
            } catch (ResponseError error) {
                call.reject(error.getMessage());
            }
        });
    }

    @PluginMethod
    public void engine(PluginCall call) {
        JSObject request = call.getObject("request");
        if (request == null) {
            call.reject("The bookkeeping request is missing.");
            return;
        }
        try {
            byte[] response = LedgerEngine.execute(request.toString().getBytes(StandardCharsets.UTF_8));
            if (response == null) {
                call.reject("The bookkeeping engine returned no response.");
                return;
            }
            call.resolve(new JSObject(new String(response, StandardCharsets.UTF_8)));
        } catch (JSONException | RuntimeException | LinkageError error) {
            call.reject("The bookkeeping engine could not process the request.");
        }
    }

    private static Connection parseLink(String link) {
        Matcher match = LINK.matcher(link);
        if (!match.matches()) {
            throw new IllegalArgumentException();
        }
        return new Connection(match.group(1), match.group(2));
    }

    private SharedPreferences storage() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    private static SecretKey credentialKey(boolean create) throws GeneralSecurityException {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        try {
            keyStore.load(null);
        } catch (IOException error) {
            throw new GeneralSecurityException(error);
        }
        SecretKey secret = (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        if (secret != null) {
            return secret;
        }
        if (!create) {
            throw new GeneralSecurityException();
        }
        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setKeySize(256)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .build());
        return generator.generateKey();
    }

    private void saveConnection(String link) throws GeneralSecurityException {
        Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
        cipher.init(Cipher.ENCRYPT_MODE, credentialKey(true));
        byte[] iv = cipher.getIV();
        if (iv.length != IV_LENGTH) {
            throw new GeneralSecurityException();
        }
        byte[] encrypted = cipher.doFinal(link.getBytes(StandardCharsets.UTF_8));
        byte[] entry = Arrays.copyOf(iv, IV_LENGTH + encrypted.length);
        System.arraycopy(encrypted, 0, entry, IV_LENGTH, encrypted.length);
        if (!storage().edit().putString(ENTRY, Base64.encodeToString(entry, Base64.NO_WRAP)).commit()) {
            throw new GeneralSecurityException();
        }
    }

    private Connection loadConnection() throws GeneralSecurityException {
        String encoded = storage().getString(ENTRY, null);
        if (encoded == null) {
            return null;
        }
        try {
            byte[] entry = Base64.decode(encoded, Base64.NO_WRAP);
            if (entry.length <= IV_LENGTH) {
                throw new GeneralSecurityException();
            }
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, credentialKey(false), new GCMParameterSpec(128, entry, 0, IV_LENGTH));
            return parseLink(new String(cipher.doFinal(entry, IV_LENGTH, entry.length - IV_LENGTH), StandardCharsets.UTF_8));
        } catch (IllegalArgumentException error) {
            throw new GeneralSecurityException(error);
        }
    }

    private static HttpsURLConnection open(URI url, String method) throws IOException {
        HttpsURLConnection connection = (HttpsURLConnection) url.toURL().openConnection();
        connection.setRequestMethod(method);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(30_000);
        connection.setReadTimeout(120_000);
        connection.setUseCaches(false);
        connection.setRequestProperty("Accept", "application/json");
        return connection;
    }

    private static JSObject rpc(Connection connection, JSObject request) throws IOException, ResponseError {
        byte[] data;
        try {
            JSObject body = new JSObject(request.toString()).put("token", connection.token);
            data = body.toString().getBytes(StandardCharsets.UTF_8);
        } catch (JSONException error) {
            throw new ResponseError("The ledger request is invalid.");
        }
        HttpsURLConnection post = open(URI.create(connection.deployment), "POST");
        URI redirect;
        try {
            post.setDoOutput(true);
            post.setRequestProperty("Content-Type", "application/json; charset=utf-8");
            post.setFixedLengthStreamingMode(data.length);
            try (OutputStream stream = post.getOutputStream()) {
                stream.write(data);
            }
            int status = post.getResponseCode();
            if (status != 302 && status != 303) {
                return response(post, status);
            }
            redirect = googleRedirect(post.getHeaderField("Location"));
        } finally {
            post.disconnect();
        }

        // ContentService redirects to a one-time Google URL. The redirected request has no body.
        HttpsURLConnection get = open(redirect, "GET");
        try {
            return response(get, get.getResponseCode());
        } finally {
            get.disconnect();
        }
    }

    private static URI googleRedirect(String location) throws ResponseError {
        if (location != null) {
            try {
                URI redirect = URI.create(location);
                if ("https".equals(redirect.getScheme()) && "script.googleusercontent.com".equals(redirect.getRawAuthority())
                    && redirect.getRawFragment() == null) {
                    return redirect;
                }
                if ("accounts.google.com".equals(redirect.getHost())) {
                    throw new ResponseError(SIGN_IN);
                }
            } catch (IllegalArgumentException ignored) {
                // Invalid redirects reach the common error below.
            }
        }
        throw new ResponseError("Google returned an unexpected Apps Script redirect. Check the deployment link.");
    }

    private static JSObject response(HttpsURLConnection http, int status) throws IOException, ResponseError {
        if (status == 401 || status == 403) {
            throw new ResponseError(SIGN_IN);
        }
        if (status < 200 || status >= 300) {
            throw new ResponseError("Google Apps Script returned HTTP " + status + ". Check the deployment and try again.");
        }
        String mime = http.getContentType();
        if (mime == null || !mime.startsWith("application/json")) {
            throw new ResponseError("The deployment did not return a ledger response. Check that it is the deployed ledger script and allows access without Google sign-in.");
        }
        try (InputStream stream = http.getInputStream(); ByteArrayOutputStream bytes = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[16 * 1024];
            int count;
            while ((count = stream.read(buffer)) != -1) {
                if (bytes.size() > MAX_RESPONSE - count) {
                    throw new ResponseError("The ledger response exceeds the app's size limit.");
                }
                bytes.write(buffer, 0, count);
            }
            JSObject body = new JSObject(new String(bytes.toByteArray(), StandardCharsets.UTF_8));
            if (!(body.opt("ok") instanceof Boolean)) {
                throw new JSONException("Missing response status");
            }
            return body;
        } catch (JSONException error) {
            throw new ResponseError("The deployment returned an invalid ledger response. Check the Apps Script version.");
        }
    }

    private static final class Connection {
        final String deployment;
        final String token;

        Connection(String deployment, String token) {
            this.deployment = deployment;
            this.token = token;
        }
    }

    private static final class ResponseError extends Exception {
        ResponseError(String message) {
            super(message);
        }
    }
}
