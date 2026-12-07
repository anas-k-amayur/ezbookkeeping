package io.ezledger.bookkeeping;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.util.Base64;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;

@RunWith(AndroidJUnit4.class)
public class LedgerEngineTest {
    @Test
    public void opensAnInMemoryInrProfileThroughJni() throws Exception {
        String request = "{\"tables\":{},\"operation\":{"
            + "\"method\":\"GET\",\"path\":\"/api/v1/users/profile/get.json\"}}";
        JSONObject response = new JSONObject(new String(
            LedgerEngine.execute(request.getBytes(StandardCharsets.UTF_8)), StandardCharsets.UTF_8));
        JSONObject result = response.getJSONObject("result");
        assertEquals(200, result.getInt("status"));
        byte[] payload = Base64.decode(result.getString("bodyBase64"), Base64.DEFAULT);
        JSONObject profile = new JSONObject(new String(payload, StandardCharsets.UTF_8));
        assertTrue(profile.getBoolean("success"));
        assertEquals("INR", profile.getJSONObject("result").getString("defaultCurrency"));
    }
}
