<?php
// Data health check from the command line. Reads only; nothing is changed.
//
//   php backend/cron/check_data_integrity.php
//
// Exit code 0 = every check passed, 1 = problems found or a check failed.

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    echo "Forbidden";
    exit;
}

require_once __DIR__ . '/../config.php';
require_once __DIR__ . '/../data_health.php';

$report = run_data_health($conn);
foreach ($report['checks'] as $check) {
    if ($check['error']) {
        echo "[FAILED] {$check['title']} (see the PHP error log)\n";
    } elseif ($check['count'] === 0) {
        echo "[OK]     {$check['title']}\n";
    } else {
        $more = $check['count'] - count($check['items']);
        echo "[CHECK]  {$check['title']}: {$check['count']}\n";
        echo "         " . implode(', ', $check['items']) . ($more > 0 ? " and $more more" : '') . "\n";
        echo "         {$check['meaning']}\n";
    }
}
echo "Problems: {$report['problems']}, checks that could not run: {$report['failed']}\n";

$conn->close();
exit($report['problems'] || $report['failed'] ? 1 : 0);
