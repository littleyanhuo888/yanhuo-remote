package top.yanhuo.remote.v2;

import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.WebView;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;

public class MainActivity extends BridgeActivity {
    private static final int SYSTEM_BAR_COLOR = Color.parseColor("#171717");

    /**
     * 通过 Capacitor App 插件标准 backButton 通路桥接硬件返回键。
     * Web 端源码不归属 mobile 壳，因此这里在每次页面加载完成后注入一次幂等监听；
     * 监听回调先在 V2 Web 根历史条目或单条目边界吞掉事件，其余情况只调用 window.history.back()，让 V2 Web 的 History API 导航状态机统一处理；不能用 WebView.canGoBack 判断，因为它不可靠反映同文档 pushState 条目。
     */
    private static final String BACK_BRIDGE_JS =
        "(function(){" +
        "var FLAG='__yhRemoteBackBridgeInstalled';" +
        "function back(){try{var state=window.history.state;if((state&&state.root===true)||(!state&&window.history.length<=1)){var cap=window.Capacitor;if(cap&&cap.Plugins&&cap.Plugins.App&&typeof cap.Plugins.App.minimizeApp==='function'){cap.Plugins.App.minimizeApp();}return;}window.history.back();}catch(error){}}" +
        "function install(){" +
        "try{" +
        "if(window[FLAG]){return true;}" +
        "var cap=window.Capacitor;" +
        "if(!cap||!cap.Plugins||!cap.Plugins.App||typeof cap.Plugins.App.addListener!=='function'){return false;}" +
        "cap.Plugins.App.addListener('backButton',back);" +
        "window[FLAG]=true;" +
        "return true;" +
        "}catch(error){return false;}" +
        "}" +
        "if(install()){return;}" +
        "var attempts=0;" +
        "var timer=window.setInterval(function(){" +
        "attempts+=1;" +
        "if(install()||attempts>=40){window.clearInterval(timer);}" +
        "},100);" +
        "})();";

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        bridgeBuilder.addWebViewListener(new WebViewListener() {
            @Override
            public void onPageLoaded(WebView webView) {
                installNativeVersion(webView);
                installBackBridge(webView);
            }
        });
        super.onCreate(savedInstanceState);
        configureSystemBars();
    }

    private void installNativeVersion(WebView webView) {
        if (webView == null) {
            return;
        }
        String js = "window.__YH_NATIVE_VERSION__={versionCode:" + BuildConfig.VERSION_CODE
            + ",versionName:'" + BuildConfig.VERSION_NAME + "'};";
        webView.evaluateJavascript(js, null);
    }

    private void installBackBridge(WebView webView) {
        if (webView != null) {
            webView.evaluateJavascript(BACK_BRIDGE_JS, null);
        }
    }

    @SuppressWarnings("deprecation")
    private void configureSystemBars() {
        Window window = getWindow();
        WindowCompat.setDecorFitsSystemWindows(window, false);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS);
        window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION);
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        window.setStatusBarColor(SYSTEM_BAR_COLOR);
        window.setNavigationBarColor(SYSTEM_BAR_COLOR);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.setStatusBarContrastEnforced(false);
            window.setNavigationBarContrastEnforced(false);
        }

        WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
        controller.setAppearanceLightStatusBars(false);
        controller.setAppearanceLightNavigationBars(false);
    }
}
