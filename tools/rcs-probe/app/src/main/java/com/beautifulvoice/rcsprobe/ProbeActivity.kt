package com.beautifulvoice.rcsprobe

import android.Manifest
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.pm.PackageManager
import android.database.ContentObserver
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * ISS-262-01: 삼성 메시지가 채팅+(RCS)로 주고받은 글, 특히 원장이 "보낸" 글을 READ_SMS만으로 읽을 수 있는지 본다.
 * 후보 저장소마다 열리는지(readable·locked·absent), 열 이름, 최근 줄의 방향·시각·상태를 보인다.
 * 개인정보: 본문은 "찾을 말"(기본 "테스트")이 든 줄만 보이고, 나머지는 글자 수만. 번호는 끝 4자리만. 인터넷 권한 없음.
 */
class ProbeActivity : Activity() {
    private lateinit var output: TextView
    private lateinit var keyword: EditText
    private val handler = Handler(Looper.getMainLooper())
    private val observers = mutableListOf<ContentObserver>()
    private val clock = SimpleDateFormat("MM-dd HH:mm:ss", Locale.KOREA)

    // 후보 저장소. 삼성 채팅+는 content://im/* 에 둔다고 알려져 있다. 나머지는 비교용(일반 문자·MMS·통합 대화).
    private val candidates = listOf(
        "content://im/chat",
        "content://im/thread",
        "content://im/ft_original",
        "content://mms-sms/complete-conversations",
        "content://mms-sms/conversations?simple=true",
        "content://sms",
        "content://mms",
    )
    private val watched = listOf("content://im", "content://im/chat", "content://mms-sms", "content://sms")

    // 값을 그대로 보여도 되는 열(방향·종류·시각·상태·id 같은 것). 본문·번호 열은 따로 다룬다.
    private val safeColumn = Regex("(?i)^(_id|thread_id|type|msg_box|message_type|direction|date|date_sent|timestamp|inserted_timestamp|delivered_timestamp|status|delivery_status|read|seen|is_group|chat_type|session_id|content_type|sim_slot|sim_imsi|service_type|reserved|hidden|deleted|recipients_count|is_bot|creator|locked|m_type|msg_type|im_type|transport)$")
    private val bodyColumn = Regex("(?i)^(body|text|content|snippet|message|msg_body|sub)$")
    private val addressColumn = Regex("(?i)^(address|address_id|recipients|recipient_ids|sender|remote_uri|from_address|to_address|participants|number)$")

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(32, 48, 32, 32) }
        root.addView(TextView(this).apply {
            text = "채팅+ 탐침 (${Build.MANUFACTURER} ${Build.MODEL}, Android ${Build.VERSION.RELEASE})"
            textSize = 16f
        })
        keyword = EditText(this).apply { setText("테스트"); hint = "본문을 보일 줄의 찾을 말" }
        root.addView(keyword)
        val buttons = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        buttons.addView(button("1. 권한") { requestPermissions(arrayOf(Manifest.permission.READ_SMS), 1) })
        buttons.addView(button("2. 검사") { runProbe() })
        buttons.addView(button("3. 감시") { toggleWatch() })
        buttons.addView(button("복사") { copy() })
        root.addView(buttons)
        output = TextView(this).apply { textSize = 12f; setTextIsSelectable(true) }
        root.addView(ScrollView(this).apply { addView(output) },
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        log("READ_SMS: ${if (granted()) "허용됨" else "아직 없음 — [1. 권한]"}")
    }

    private fun button(label: String, onClick: () -> Unit) = Button(this).apply { text = label; setOnClickListener { onClick() } }
    private fun granted() = checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED
    private fun log(line: String) { output.append(line + "\n") }

    private fun runProbe() {
        output.text = ""
        log("== 검사 ${clock.format(Date())} · READ_SMS ${if (granted()) "허용" else "없음"}")
        for (uri in candidates) probe(Uri.parse(uri))
        log("== 끝. 채팅+로 보낸 글이 어느 저장소에 \"보냄\" 방향으로 보이는지 보세요.")
    }

    private fun probe(uri: Uri) {
        log("\n[$uri]")
        val cursor: Cursor? = try {
            contentResolver.query(uri, null, null, null, null)
        } catch (e: SecurityException) {
            log("  locked — ${e.message?.take(160)}"); return
        } catch (e: IllegalArgumentException) {
            log("  absent — ${e.message?.take(120)}"); return
        } catch (e: RuntimeException) {
            log("  error ${e.javaClass.simpleName} — ${e.message?.take(120)}"); return
        }
        if (cursor == null) { log("  absent — 커서 없음"); return }
        cursor.use { c ->
            log("  readable · ${c.count}줄 · 열 ${c.columnCount}개")
            log("  열: ${c.columnNames.joinToString(", ")}")
            // 최근 줄을 보려고 끝에서부터 8줄.
            val start = (c.count - 1).coerceAtLeast(-1)
            var shown = 0
            var pos = start
            val newest = c.columnNames.any { it.equals("date", true) } || c.columnNames.any { it.equals("timestamp", true) }
            val rows = mutableListOf<String>()
            if (c.moveToFirst()) {
                do { rows += describe(c) } while (c.moveToNext() && rows.size < 400)
            }
            // 날짜 열이 있으면 큰 값(최근)부터 보이도록 문자열 앞의 시각으로 정렬한다.
            val ordered = if (newest) rows.sortedByDescending { it.substringBefore("|") } else rows.asReversed()
            for (row in ordered) {
                if (shown >= 8) break
                log("  · ${row.substringAfter("|")}")
                shown++
            }
            if (pos < 0 && shown == 0) log("  (줄 없음)")
        }
    }

    /** "정렬키|보일 글". 본문은 찾을 말이 든 줄만, 번호는 끝 4자리만. */
    private fun describe(c: Cursor): String {
        val needle = keyword.text.toString().trim()
        val parts = mutableListOf<String>()
        var sortKey = ""
        for (i in 0 until c.columnCount) {
            val name = c.columnNames[i]
            val value = try { c.getString(i) } catch (_: RuntimeException) { "<blob>" } ?: continue
            when {
                safeColumn.matches(name) -> {
                    if (name.equals("date", true) || name.equals("timestamp", true)) {
                        sortKey = value.padStart(16, '0')
                        parts += "$name=${value}(${asTime(value)})"
                    } else parts += "$name=$value"
                }
                bodyColumn.matches(name) ->
                    parts += if (needle.isNotEmpty() && value.contains(needle)) "$name=\"${value.take(80)}\"" else "$name=(${value.length}자)"
                addressColumn.matches(name) ->
                    parts += "$name=****${value.filter { it.isDigit() }.takeLast(4)}"
            }
        }
        return "$sortKey|${parts.joinToString(" ")}"
    }

    private fun asTime(raw: String): String {
        val n = raw.toLongOrNull() ?: return "?"
        val ms = if (n < 100_000_000_000L) n * 1000 else n
        return clock.format(Date(ms))
    }

    /** 저장소 변경 알림이 오는지, 보낸 뒤 몇 초 만에 오는지(ISS-262-01 #4·#5). */
    private fun toggleWatch() {
        if (observers.isNotEmpty()) {
            observers.forEach { contentResolver.unregisterContentObserver(it) }
            observers.clear(); log("== 감시 끔 ${clock.format(Date())}"); return
        }
        for (uri in watched) {
            val observer = object : ContentObserver(handler) {
                override fun onChange(selfChange: Boolean, changed: Uri?) {
                    log("  변경 알림 ${clock.format(Date())} · 등록=$uri · 바뀐=${changed ?: "-"}")
                }
            }
            try {
                contentResolver.registerContentObserver(Uri.parse(uri), true, observer)
                observers += observer
            } catch (e: RuntimeException) {
                log("  감시 실패 $uri — ${e.javaClass.simpleName}")
            }
        }
        log("== 감시 켬 ${clock.format(Date())} — 이제 채팅+로 한 통 보내 보세요")
    }

    private fun copy() {
        val clipboard = getSystemService(ClipboardManager::class.java)
        clipboard.setPrimaryClip(ClipData.newPlainText("rcs-probe", output.text))
        log("== 복사함")
    }

    override fun onDestroy() {
        observers.forEach { contentResolver.unregisterContentObserver(it) }
        super.onDestroy()
    }
}
