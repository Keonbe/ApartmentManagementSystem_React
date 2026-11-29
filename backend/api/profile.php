<?php
header('Content-Type: application/json');
require_once __DIR__ . '/../cors.php';
header("Access-Control-Allow-Methods: GET, POST, OPTIONS");
header("Access-Control-Allow-Headers: Content-Type, Authorization, X-User-Id, X-Admin-Id");

require_once "../config.php";

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(200);
    exit();
}

// ─── 1. FETCH PROFILE RECORDS (GET) ───
if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    // A profile is always fetched for the caller's own verified session —
    // an ?email= query string is no longer trusted as identity.
    $auth = require_user($conn);

    $stmt = $conn->prepare("SELECT first_name, middle_name, last_name, suffix, contact_no, gender, avatar_url, emergency_name, emergency_relationship, emergency_phone FROM users WHERE id = ?");
    $stmt->bind_param("i", $auth['id']);
    $stmt->execute();
    $result = $stmt->get_result();

    if ($result->num_rows > 0) {
        $user_data = $result->fetch_assoc();
        echo json_encode(["success" => true, "data" => $user_data]);
    } else {
        echo json_encode(["success" => false, "message" => "User not found"]);
    }

    $stmt->close();
    $conn->close();
    exit;
}

// ─── 2. AVATAR MULTIPART FILE UPLOAD (POST with $_FILES) ───
if ($_SERVER['REQUEST_METHOD'] === 'POST' && isset($_FILES['avatar'])) {
    // The uploaded avatar always belongs to the caller's own verified
    // session — the old "oldEmail" body field is no longer trusted for
    // routing, since it let anyone overwrite anyone else's avatar.
    $auth = require_user($conn);

    $base_path = dirname(__DIR__);
    $upload_dir = $base_path . "/uploads/avatars/";
    
    if (!is_dir($upload_dir)) {
        mkdir($upload_dir, 0755, true);
    }
    
    $file_extension = strtolower(pathinfo($_FILES['avatar']['name'], PATHINFO_EXTENSION));
    
    $allowed_extensions = ['jpg', 'jpeg', 'png', 'webp'];
    if (!in_array($file_extension, $allowed_extensions)) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Invalid extension. Image formats allowed: JPG, PNG, WEBP"]);
        exit;
    }

    $finfo = finfo_open(FILEINFO_MIME_TYPE);
    $mime = finfo_file($finfo, $_FILES['avatar']['tmp_name']);
    finfo_close($finfo);

    $allowed_mimes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!in_array($mime, $allowed_mimes)) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Invalid image file format."]);
        exit;
    }

    $file_name = time() . "_" . bin2hex(random_bytes(16)) . "." . $file_extension;
    $server_path = $upload_dir . $file_name;
    
    $relative_path = "uploads/avatars/" . $file_name;
    
    if (move_uploaded_file($_FILES['avatar']['tmp_name'], $server_path)) {
        $stmt = $conn->prepare("UPDATE users SET avatar_url = ? WHERE id = ?");
        $stmt->bind_param("si", $relative_path, $auth['id']);
        
        if ($stmt->execute()) {
            log_activity($conn, $auth['id'], 'user', 'Updated Profile Photo', "User #{$auth['id']} uploaded a new profile photo");
            echo json_encode([
                "success" => true,
                "message" => "Avatar updated successfully",
                "avatar_url" => $relative_path
            ]);
        } else {
            echo json_encode(["success" => false, "message" => "Failed to update avatar file registry entry"]);
        }
        $stmt->close();
    } else {
        echo json_encode(["success" => false, "message" => "Failed to move file to backend asset directories"]);
    }
    
    $conn->close();
    exit;
}

// ─── 3. TEXT UPDATES & AVATAR CLEARING (POST with JSON Payload) ───
if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    // Every write in this branch targets the caller's own account — this
    // used to be keyed on a client-supplied "oldEmail" with no re-auth,
    // which allowed reassigning any account's login email to an attacker's
    // address (an account-takeover primitive). The authenticated session's
    // own id is now the only thing that can ever be updated.
    $auth = require_user($conn);

    $input = read_json_input();
    $clear_avatar = $input['clearAvatar'] ?? false;

    // INTERCEPT LOGIC: Handle the delete avatar signal before updating other details
    if ($clear_avatar) {
        $stmt = $conn->prepare("UPDATE users SET avatar_url = '' WHERE id = ?");
        $stmt->bind_param("i", $auth['id']);

        if ($stmt->execute()) {
            log_activity($conn, $auth['id'], 'user', 'Removed Profile Photo', "User #{$auth['id']} removed their profile photo");
            echo json_encode(["success" => true, "message" => "Avatar path removed successfully"]);
        } else {
            echo json_encode(["success" => false, "message" => "Failed to clear avatar from database layout row"]);
        }
        $stmt->close();
        $conn->close();
        exit;
    }

    // Standard profile text updates processing context
    $new_email = $input['email'] ?? $_POST['email'] ?? '';
    $first_name = $input['firstName'] ?? $_POST['firstName'] ?? '';
    $middle_name = $input['middleName'] ?? $_POST['middleName'] ?? '';
    $last_name = $input['lastName'] ?? $_POST['lastName'] ?? '';
    $suffix = $input['suffix'] ?? $_POST['suffix'] ?? '';
    $contact_no = $input['contactNo'] ?? $_POST['contactNo'] ?? '';
    $gender = $input['gender'] ?? $_POST['gender'] ?? '';

    if (empty($new_email) || empty($first_name) || empty($last_name)) {
        echo json_encode(["success" => false, "message" => "Required profile detail text inputs are missing"]);
        exit;
    }

    if (!filter_var($new_email, FILTER_VALIDATE_EMAIL)) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Please enter a valid email address."]);
        exit;
    }

    if (mb_strlen($first_name) > 30) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "First name must be 30 characters or fewer."]);
        exit;
    }
    if (!empty($middle_name) && mb_strlen($middle_name) > 50) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Middle name must be 50 characters or fewer."]);
        exit;
    }
    if (mb_strlen($last_name) > 30) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Last name must be 30 characters or fewer."]);
        exit;
    }
    if (!empty($suffix) && mb_strlen($suffix) > 20) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Suffix must be 20 characters or fewer."]);
        exit;
    }
    if (mb_strlen($new_email) > 190) {
        http_response_code(422);
        echo json_encode(["success" => false, "message" => "Email address must be 190 characters or fewer."]);
        exit;
    }

    // The email is the sign-in name and where password resets go, so changing it
    // needs the password: an unlocked screen or a stolen session is not enough.
    // Same throttle as change_password.php. Checked before the duplicate lookup,
    // which would otherwise tell anyone with a session which addresses exist.
    $own = $conn->prepare("SELECT email_address, password FROM users WHERE id = ?");
    $own->bind_param("i", $auth['id']);
    $own->execute();
    $account = $own->get_result()->fetch_assoc();
    $own->close();
    if ($account && strcasecmp(trim((string)$new_email), trim((string)$account['email_address'])) !== 0) {
        $password = (string)($input['current_password'] ?? $_POST['current_password'] ?? '');
        if ($password === '') validation_fail(['current_password' => 'Enter your current password to change the email address.']);
        $ip = $_SERVER['REMOTE_ADDR'] ?? '127.0.0.1';
        if ($throttled = login_throttle_message($conn, $ip, $account['email_address'])) {
            http_response_code(429);
            echo json_encode(["success" => false, "message" => $throttled]);
            exit;
        }
        if (!password_verify($password, $account['password'])) {
            record_login_failure($conn, $ip, $account['email_address']);
            validation_fail(['current_password' => 'Incorrect current password.']);
        }
        clear_login_failures($conn, $account['email_address']);
    }

    // email_address is UNIQUE. Without this check a taken address made the UPDATE
    // fail silently (mysqli does not throw here), yet the response still said
    // the profile was saved.
    $dup = $conn->prepare("SELECT 1 FROM users WHERE email_address = ? AND id <> ?");
    $dup->bind_param("si", $new_email, $auth['id']);
    $dup->execute();
    $taken = (bool)$dup->get_result()->fetch_assoc();
    $dup->close();
    if ($taken) {
        http_response_code(409);
        echo json_encode(["success" => false, "message" => "That email address is already used by another account."]);
        exit;
    }

    // ── Contact Number Validation (F-1) ──
    // Stored normalized as +639XXXXXXXXX (the form has a fixed +63 prefix).
    if (!empty($contact_no)) {
        $contact_no = normalize_ph_mobile($contact_no);
        if ($contact_no === null) {
            http_response_code(422);
            echo json_encode(["success" => false, "message" => "Invalid Philippine mobile number (e.g. +63 912 345 6789)."]);
            exit;
        }
    }

    // Emergency contact: only touched when the client sends it. All three empty
    // clears it; filling only some, or using the tenant's own number, is refused.
    $emergency_sent = isset($input['emergencyName']) || isset($input['emergencyRelationship']) || isset($input['emergencyPhone'])
        || isset($_POST['emergencyName']) || isset($_POST['emergencyRelationship']) || isset($_POST['emergencyPhone']);
    $emergency = null;
    if ($emergency_sent) {
        $pick = fn($k) => $input[$k] ?? $_POST[$k] ?? '';
        [$emergency_errors, $emergency_phone_norm] = emergency_contact_check(
            $pick('emergencyName'), $pick('emergencyRelationship'), $pick('emergencyPhone'),
            $contact_no === '' ? null : $contact_no, false
        );
        if ($emergency_errors) validation_fail($emergency_errors);
        $emergency = $emergency_phone_norm === null
            ? [null, null, null]
            : [trim((string)$pick('emergencyName')), trim((string)$pick('emergencyRelationship')), $emergency_phone_norm];
    }

    // Which fields change, for the audit log — names only, never the values.
    $before_stmt = $conn->prepare("SELECT first_name, middle_name, last_name, suffix, contact_no, gender, email_address, emergency_name, emergency_relationship, emergency_phone FROM users WHERE id = ?");
    $before_stmt->bind_param("i", $auth['id']);
    $before_stmt->execute();
    $before = $before_stmt->get_result()->fetch_assoc() ?: [];
    $before_stmt->close();
    $after = ['first_name' => $first_name, 'middle_name' => $middle_name, 'last_name' => $last_name, 'suffix' => $suffix,
              'contact_no' => $contact_no, 'gender' => $gender, 'email_address' => $new_email];
    if ($emergency !== null) {
        $after['emergency_name'] = (string)$emergency[0];
        $after['emergency_relationship'] = (string)$emergency[1];
        $after['emergency_phone'] = (string)$emergency[2];
    }
    $changed_fields = array_keys(array_filter($after, fn($v, $k) => (string)($before[$k] ?? '') !== (string)$v, ARRAY_FILTER_USE_BOTH));

    $conn->begin_transaction();
    try {
        $stmt1 = $conn->prepare("UPDATE users SET first_name = ?, middle_name = ?, last_name = ?, suffix = ?, contact_no = ?, gender = ?, email_address = ? WHERE id = ?");
        $stmt1->bind_param("sssssssi", $first_name, $middle_name, $last_name, $suffix, $contact_no, $gender, $new_email, $auth['id']);
        $stmt1->execute();
        $stmt1->close();

        if ($emergency !== null) {
            $stmt_e = $conn->prepare("UPDATE users SET emergency_name = ?, emergency_relationship = ?, emergency_phone = ? WHERE id = ?");
            $stmt_e->bind_param("sssi", $emergency[0], $emergency[1], $emergency[2], $auth['id']);
            $stmt_e->execute();
            $stmt_e->close();
        }

        $stmt2 = $conn->prepare("UPDATE rent_applications SET first_name = ?, last_name = ?, suffix = ?, contact_no = ?, email = ? WHERE user_id = ?");
        $stmt2->bind_param("sssssi", $first_name, $last_name, $suffix, $contact_no, $new_email, $auth['id']);
        $stmt2->execute();
        $stmt2->close();

        $conn->commit();
        if ($changed_fields) {
            log_activity($conn, $auth['id'], 'user', 'Updated Profile', "Changed: " . implode(', ', $changed_fields));
        }
        echo json_encode(["success" => true, "message" => "Profile text values stored successfully"]);
    } catch (Exception $e) {
        $conn->rollback();
        server_error_response($e, "Failed to save your profile.");
    }

    $conn->close();
    exit;
}

echo json_encode(["success" => false, "message" => "Invalid processing routing protocol requested"]);
?>