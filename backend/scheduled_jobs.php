<?php
// The recurring jobs (backend/cron). Each stamps its last finished run here, so
// the admin Dashboard and check_environment.php can say when one has stopped. A
// host with no scheduler is covered for the daily clean-up: the first page visit
// of the day runs it too (get_notifications.php).

if (basename($_SERVER['SCRIPT_FILENAME'] ?? '') === basename(__FILE__)) {
    http_response_code(403);
    exit('Forbidden');
}

// title and every are shown to the admin; late_after is in minutes.
const SCHEDULED_JOBS = [
    // Two days: with no scheduler, one day without a visitor is not a fault.
    'sweep' => ['title' => 'Daily clean-up', 'script' => 'daily_sweep.php', 'setting' => 'cron_sweep_last_run', 'every' => 'once a day', 'late_after' => 48 * 60],
    'queue' => ['title' => 'Email and SMS sending', 'script' => 'process_queue.php', 'setting' => 'notification_queue_last_run', 'every' => 'every minute', 'late_after' => 15],
    'reconcile' => ['title' => 'Online payment check', 'script' => 'reconcile_payments.php', 'setting' => 'cron_reconcile_last_run', 'every' => 'every 15 minutes', 'late_after' => 60],
];

// The seeded value of notification_queue_last_run, meaning "never".
const SCHEDULED_JOB_NEVER = '2000-01-01 00:00:00';

const LOG_ROTATE_BYTES = 5 * 1024 * 1024;

// The end of the daily clean-up, after the reminders, billing and expiry steps:
// shared by cron/daily_sweep.php and the first page visit of the day, so both do
// the same work. A step that throws leaves the run unstamped.
function finish_daily_jobs($conn) {
    require_once __DIR__ . '/followups.php';
    require_once __DIR__ . '/data_health.php';
    // Quiet inquiries close, answered problem reports resolve (Inquiries -> settings).
    $result = [
        'inquiries_auto_closed' => close_stale_inquiries($conn),
        'reports_auto_resolved' => resolve_stale_complaints($conn),
        'logs_rotated' => rotate_logs(__DIR__ . '/logs'),
    ];
    // Last, so it sees the records as the steps above left them.
    $result['records_to_check'] = notify_data_health($conn)['problems'];
    record_job_run($conn, 'sweep');
    return $result;
}

// Call as a job's last step. Never fails the job it records.
function record_job_run($conn, $job) {
    $key = SCHEDULED_JOBS[$job]['setting'] ?? null;
    if (!$key) return false;
    try {
        $stmt = $conn->prepare("INSERT INTO system_settings (setting_key, setting_value) VALUES (?, NOW())
                                ON DUPLICATE KEY UPDATE setting_value = NOW()");
        $stmt->bind_param('s', $key);
        $stmt->execute();
        $stmt->close();
        return true;
    } catch (Throwable $e) {
        error_log("[AMS] record_job_run($job): " . $e->getMessage());
        return false;
    }
}

// One row per job: key, title, script, every, last_run (null = never), needed
// (false when the feature it serves is switched off) and overdue.
function scheduled_job_health($conn) {
    // Both clocks come from the database, which wrote the stamps.
    $now = $conn->query("SELECT NOW() AS t")->fetch_assoc()['t'];
    $keys = array_merge(array_column(SCHEDULED_JOBS, 'setting'),
        ['notifications_email_enabled', 'notifications_sms_enabled', 'notifications_dispatch_mode', 'paymongo_secret_key']);
    $in = "'" . implode("','", $keys) . "'";
    $settings = [];
    $res = $conn->query("SELECT setting_key, setting_value FROM system_settings WHERE setting_key IN ($in)");
    while ($row = $res->fetch_assoc()) $settings[$row['setting_key']] = (string)$row['setting_value'];

    $paymongo = (string)(ams_env_setting('paymongo_secret_key') ?: ($settings['paymongo_secret_key'] ?? ''));
    $needed = [
        'sweep' => true,
        // 'sync' sends inside the request, so nothing waits for the queue job.
        'queue' => (($settings['notifications_email_enabled'] ?? '0') === '1' || ($settings['notifications_sms_enabled'] ?? '0') === '1')
            && ($settings['notifications_dispatch_mode'] ?? 'queue') !== 'sync',
        // Optional: lapsing checkouts are checked from page visits and the desk has
        // "Check with PayMongo", so it is expected only once it has been scheduled.
        'reconcile' => $paymongo !== '' && ($settings['cron_reconcile_last_run'] ?? '') !== '',
    ];

    $jobs = [];
    foreach (SCHEDULED_JOBS as $key => $job) {
        $last = $settings[$job['setting']] ?? '';
        if ($last === '' || $last <= SCHEDULED_JOB_NEVER) $last = null;
        $late = $last === null || strtotime($now) - strtotime($last) > $job['late_after'] * 60;
        $jobs[] = [
            'key' => $key, 'title' => $job['title'], 'script' => $job['script'], 'every' => $job['every'],
            'last_run' => $last, 'needed' => $needed[$key], 'overdue' => $needed[$key] && $late,
        ];
    }
    return $jobs;
}

// "Email and SMS sending (process_queue.php) has not run since …" for one overdue job.
function scheduled_job_warning(array $job) {
    return "{$job['title']} (backend/cron/{$job['script']}) "
        . ($job['last_run'] === null ? 'has never run' : "has not run since {$job['last_run']}")
        . "; schedule it {$job['every']}.";
}

// Renames each *.log over the size limit to *.log.1, replacing the previous one.
// A file another process holds open is left for the next day. Returns the number moved.
function rotate_logs($dir, $max_bytes = LOG_ROTATE_BYTES) {
    $moved = 0;
    foreach (glob(rtrim($dir, '/\\') . '/*.log') ?: [] as $file) {
        clearstatcache(true, $file);
        if (!is_file($file) || filesize($file) <= $max_bytes) continue;
        if (@rename($file, "$file.1")) $moved++;
        else error_log("[AMS] could not rotate $file");
    }
    return $moved;
}
