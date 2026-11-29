<?php
header('Content-Type: application/json');
require_once __DIR__ . '/../cors.php';
header("Access-Control-Allow-Methods: GET, POST, OPTIONS");
header("Access-Control-Allow-Headers: Content-Type, Authorization, X-User-Id, X-Admin-Id");
require_once "../config.php";
if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') { http_response_code(200); exit(); }

// Admin account management (checklist 11.1). The acting admin is the session
// user — the old code read X-Admin-Id, so the "cannot modify your own account"
// guard and every audit entry depended on a header the client chooses.
$admin_id = require_admin($conn);

const MAX_ADMIN_ACCOUNTS = 3;

function fail($code, $message) {
    http_response_code($code);
    echo json_encode(["success" => false, "message" => $message]);
    exit;
}

function active_admin_count($conn) {
    return (int)$conn->query("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND is_archived = 0")->fetch_assoc()['c'];
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    $result = $conn->query("
        SELECT id, first_name, middle_name, last_name, suffix, contact_no, gender, email_address, role, is_archived, anonymized_at
        FROM users
        ORDER BY role DESC, first_name, last_name
    ");
    $locked = locked_login_emails($conn);
    $users = [];
    while ($row = $result->fetch_assoc()) {
        $users[] = [
            'id'           => (int)$row['id'],
            'first_name'   => $row['first_name'],
            'middle_name'  => $row['middle_name'],
            'last_name'    => $row['last_name'],
            'suffix'       => $row['suffix'],
            'contact_no'   => $row['contact_no'],
            'gender'       => $row['gender'],
            'email'        => $row['email_address'],
            'role'         => $row['role'],
            'is_archived'  => (int)($row['is_archived'] ?? 0),
            'is_anonymized' => !empty($row['anonymized_at']),
            'is_locked'    => isset($locked[strtolower(trim((string)$row['email_address']))]),
            'is_self'      => (int)$row['id'] === $admin_id,
        ];
    }
    echo json_encode(["success" => true, "users" => $users, "max_admins" => MAX_ADMIN_ACCOUNTS]);
    $conn->close();
    exit;
}

$data = read_json_input();
$action  = $data['action']  ?? '';
$user_id = (int)($data['user_id'] ?? 0);

if (!$user_id || !$action) fail(422, "Missing action or user_id");

// An admin changes their own details, password and role from Account Settings,
// never here — otherwise the last admin could demote or lock out themselves.
if ($user_id === $admin_id) fail(409, "You cannot change your own account here. Use Account Settings instead.");

$stmt = $conn->prepare("SELECT id, email_address, role, is_archived, anonymized_at FROM users WHERE id = ?");
$stmt->bind_param("i", $user_id);
$stmt->execute();
$target = $stmt->get_result()->fetch_assoc();
$stmt->close();
if (!$target) fail(404, "User not found.");
$target_label = "{$target['email_address']} (ID $user_id)";

switch ($action) {
    case 'update':
        // Plain values into a prepared statement. These used to go through
        // real_escape_string first as well, so "O'Brien" was stored as "O\'Brien".
        $fn = trim((string)($data['first_name'] ?? ''));
        $mn = trim((string)($data['middle_name'] ?? ''));
        $ln = trim((string)($data['last_name'] ?? ''));
        $sx = trim((string)($data['suffix'] ?? ''));
        $ph = trim((string)($data['contact_no'] ?? ''));
        $gd = trim((string)($data['gender'] ?? ''));
        $em = trim((string)($data['email'] ?? ''));

        if ($fn === '' || $ln === '' || $em === '') fail(422, "First name, last name, and email are required.");
        if (!filter_var($em, FILTER_VALIDATE_EMAIL)) fail(422, "Please enter a valid email address.");
        if (mb_strlen($fn) > 30) fail(422, "First name must be 30 characters or fewer.");
        if ($mn !== '' && mb_strlen($mn) > 50) fail(422, "Middle name must be 50 characters or fewer.");
        if (mb_strlen($ln) > 30) fail(422, "Last name must be 30 characters or fewer.");
        if ($sx !== '' && mb_strlen($sx) > 20) fail(422, "Suffix must be 20 characters or fewer.");
        if (mb_strlen($em) > 190) fail(422, "Email address must be 190 characters or fewer.");
        if (mb_strlen($gd) > 20) fail(422, "Gender must be 20 characters or fewer.");
        if ($ph !== '') {
            $ph = normalize_ph_mobile($ph); // stored as +639XXXXXXXXX
            if ($ph === null) fail(422, "Invalid Philippine mobile number (e.g. +63 912 345 6789).");
        }

        $chk = $conn->prepare("SELECT 1 FROM users WHERE email_address = ? AND id != ?");
        $chk->bind_param("si", $em, $user_id);
        $chk->execute();
        $taken = (bool)$chk->get_result()->fetch_assoc();
        $chk->close();
        if ($taken) fail(409, "Email already in use by another user.");

        $stmt = $conn->prepare("UPDATE users SET first_name=?, middle_name=?, last_name=?, suffix=?, contact_no=?, gender=?, email_address=? WHERE id=?");
        $stmt->bind_param("sssssssi", $fn, $mn, $ln, $sx, $ph, $gd, $em, $user_id);
        $stmt->execute();
        $stmt->close();
        log_activity($conn, $admin_id, 'user', 'Edited User', "Edited $target_label" . ($em !== $target['email_address'] ? "; email changed to $em" : ""));
        echo json_encode(["success" => true, "message" => "User updated."]);
        break;

    case 'reset_password':
        $new_pass = (string)($data['new_password'] ?? '');
        if ($pw_error = password_policy_error($new_pass)) fail(422, $pw_error);
        $stmt = $conn->prepare("SELECT password FROM users WHERE id = ?");
        $stmt->bind_param("i", $user_id);
        $stmt->execute();
        $current_hash = (string)($stmt->get_result()->fetch_assoc()['password'] ?? '');
        $stmt->close();
        if ($current_hash !== '' && password_verify($new_pass, $current_hash)) {
            fail(422, "New password must be different from the user's current password.");
        }
        $hash = password_hash($new_pass, PASSWORD_BCRYPT);
        $stmt = $conn->prepare("UPDATE users SET password=? WHERE id=?");
        $stmt->bind_param("si", $hash, $user_id);
        $stmt->execute();
        $stmt->close();
        $ended = revoke_user_sessions($conn, $user_id);
        // The new password works at once, not after the failed-attempt wait.
        clear_login_failures($conn, $target['email_address']);
        log_activity($conn, $admin_id, 'user', 'Reset User Password', "Reset password for $target_label; $ended session(s) signed out");
        echo json_encode(["success" => true, "message" => "Password reset. The user has been signed out everywhere."]);
        break;

    case 'unlock':
        // Ends the wait after too many failed sign-ins. The password is unchanged,
        // and the per-device limit on other accounts still applies.
        if (empty(locked_login_emails($conn)[strtolower(trim((string)$target['email_address']))])) {
            fail(409, "This account is not locked.");
        }
        clear_login_failures($conn, $target['email_address']);
        log_activity($conn, $admin_id, 'user', 'Unlocked Sign-in', "Cleared the failed sign-in attempts of $target_label");
        echo json_encode(["success" => true, "message" => "Account unlocked. They can sign in again."]);
        break;

    case 'set_role':
        $role = $data['role'] ?? '';
        if (!in_array($role, ['user', 'admin'], true)) fail(422, "Invalid role.");
        if ($role === $target['role']) fail(409, "This account already has the '$role' role.");

        if ($role === 'admin') {
            if ((int)$target['is_archived'] === 1) fail(409, "Restore this account before promoting it.");
            if (active_admin_count($conn) >= MAX_ADMIN_ACCOUNTS) fail(409, "Maximum limit of " . MAX_ADMIN_ACCOUNTS . " admin accounts reached.");
        } elseif (active_admin_count($conn) <= 1) {
            fail(409, "The last remaining admin cannot be demoted.");
        }

        $stmt = $conn->prepare("UPDATE users SET role=? WHERE id=?");
        $stmt->bind_param("si", $role, $user_id);
        $stmt->execute();
        $stmt->close();
        // Their current sessions carry the old privileges in the browser; end them.
        $ended = revoke_user_sessions($conn, $user_id);
        log_activity($conn, $admin_id, 'user', 'Changed User Role', "Changed $target_label from {$target['role']} to $role; $ended session(s) signed out");
        echo json_encode(["success" => true, "message" => "Role changed to $role."]);
        break;

    case 'delete':
        if ($target['role'] === 'admin') fail(409, "Admin accounts cannot be archived. Revoke admin access first.");
        if ((int)$target['is_archived'] === 1) fail(409, "This account is already archived.");
        // Archiving here used to skip the tenancy cascade entirely: the room
        // stayed occupied, parking stayed assigned and utilities kept
        // billing (M3). archive_tenant.php is the endpoint that actually
        // ends a tenancy (end_tenancy() + tenant record archiving); this one
        // only ever archives the login, so it refuses while a lease is live.
        $open_app = $conn->prepare("SELECT id FROM rent_applications WHERE user_id = ? AND status IN ('Approved', 'active', 'pending-move-out') LIMIT 1");
        $open_app->bind_param("i", $user_id);
        $open_app->execute();
        $has_open_tenancy = $open_app->get_result()->num_rows > 0;
        $open_app->close();
        if ($has_open_tenancy) fail(409, "This tenant has an active rental. Archive them from Tenant Management first.");
        $stmt = $conn->prepare("UPDATE users SET is_archived=1 WHERE id=?");
        $stmt->bind_param("i", $user_id);
        $stmt->execute();
        $stmt->close();
        $ended = revoke_user_sessions($conn, $user_id);
        log_activity($conn, $admin_id, 'user', 'Archived User', "Archived $target_label; $ended session(s) signed out");
        echo json_encode(["success" => true, "message" => "User archived."]);
        break;

    case 'anonymize':
        // Erasure of a former tenant's personal data (RA 10173; SPRINT 177). Irreversible,
        // so the admin types ANONYMIZE; anonymize_user() does the work and refuses unless the
        // account is archived and has nothing open.
        if (($data['confirm'] ?? '') !== 'ANONYMIZE') fail(422, "Type ANONYMIZE to confirm. This cannot be undone.");
        try {
            $done = anonymize_user($conn, $user_id, $admin_id);
        } catch (AnonymizeRefused $e) {
            fail(409, $e->getMessage());
        } catch (Throwable $e) {
            error_log('[AMS] anonymize_user: ' . $e->getMessage());
            fail(500, "Could not anonymize this account. Nothing was changed.");
        }
        // No name or contact in the log: only the account id and what was done.
        log_activity($conn, $admin_id, 'user', 'Anonymized User', "User ID $user_id anonymized: " . json_encode($done['counts'])
            . ($done['files'] ? '; ' . count($done['files']) . ' file(s) could not be removed' : ''));
        echo json_encode(["success" => true, "message" => "The account's personal data was erased. Billing and contract records were kept.", "counts" => $done['counts'], "files_left" => count($done['files'])]);
        break;

    case 'unarchive':
        if (!empty($target['anonymized_at'])) fail(409, "This account was anonymized and cannot be restored.");
        if ((int)$target['is_archived'] === 0) fail(409, "This account is not archived.");
        $stmt = $conn->prepare("UPDATE users SET is_archived=0 WHERE id=?");
        $stmt->bind_param("i", $user_id);
        $stmt->execute();
        $stmt->close();
        log_activity($conn, $admin_id, 'user', 'Restored User', "Restored archived account $target_label");
        echo json_encode(["success" => true, "message" => "User restored."]);
        break;

    default:
        fail(422, "Unknown action.");
}

$conn->close();
?>
