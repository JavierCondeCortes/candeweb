import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCandemorApp } from './app.mjs';
import { runSetupCleanup } from './setups.mjs';
import { generateTotpSecret, hashPassword, totpCode } from './security.mjs';

test('gestiona acceso, permisos, versiones privadas, descargas y caducidad de setups', async () => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'candemor-setups-'));
  const browserDir = join(temporaryRoot, 'browser');
  const setupDir = join(temporaryRoot, 'data', 'setups');
  const sentEmails = [];
  await mkdir(browserDir, { recursive: true });
  await writeFile(join(browserDir, 'index.html'), '<!doctype html><app-root></app-root>');
  const app = createCandemorApp({
    rootDir: temporaryRoot,
    databasePath: join(temporaryRoot, 'data', 'test.db'),
    uploadDir: join(temporaryRoot, 'data', 'uploads'),
    setupDir,
    browserDir,
    secureCookies: false,
    publicAppUrl: 'https://candemor.test',
    emailService: {
      isConfigured: () => true,
      configurationIssue: () => null,
      async send(message) {
        sentEmails.push(message);
        return { status: 'sent', sentAt: new Date().toISOString() };
      },
    },
  });
  await listen(app.server);
  const address = app.server.address();
  assert(address && typeof address !== 'string');
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    const ownerSetup = await jsonRequest(baseUrl, '/api/admin/setup', {
      method: 'POST',
      body: {
        email: 'owner@candemor.test',
        displayName: 'Owner Candemor',
        password: 'password-owner-123',
      },
    });
    assert.equal(ownerSetup.status, 201);
    const ownerCookie = sessionCookieFrom(ownerSetup.response);
    const ownerCsrf = ownerSetup.data.csrfToken;
    const ownerBeforeMfa = await jsonRequest(baseUrl, '/api/setup-access/session', {
      cookie: ownerCookie,
    });
    assert.equal(ownerBeforeMfa.status, 200);
    assert.equal(ownerBeforeMfa.data.authenticated, false);
    const blockedOwnerManagement = await jsonRequest(baseUrl, '/api/setup-access/users', {
      cookie: ownerCookie,
    });
    assert.equal(blockedOwnerManagement.status, 403);
    assert.equal(blockedOwnerManagement.data.error.code, 'MFA_SETUP_REQUIRED');
    const ownerMfa = await jsonRequest(baseUrl, '/api/admin/mfa/setup', {
      method: 'POST',
      cookie: ownerCookie,
      csrf: ownerCsrf,
      body: {},
    });
    assert.equal(ownerMfa.status, 200);
    const ownerMfaConfirm = await jsonRequest(baseUrl, '/api/admin/mfa/confirm', {
      method: 'POST',
      cookie: ownerCookie,
      csrf: ownerCsrf,
      body: { code: totpCode(ownerMfa.data.secret) },
    });
    assert.equal(ownerMfaConfirm.status, 200);
    assert.equal(ownerMfaConfirm.data.emailDelivery.status, 'sent');
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0].to, 'owner@candemor.test');
    assert.ok(
      ownerMfaConfirm.data.recoveryCodes.every((code) => sentEmails[0].text.includes(code)),
    );
    const ownerManagement = await jsonRequest(baseUrl, '/api/setup-access/users', {
      cookie: ownerCookie,
    });
    assert.equal(ownerManagement.status, 200);

    const adminId = 'setup-admin';
    const adminSecret = generateTotpSecret();
    const timestamp = new Date().toISOString();
    app.db
      .prepare(
        `INSERT INTO admin_profiles
         (id, email, display_name, password_hash, role, is_owner, active, totp_secret,
          totp_enabled, email_verified_at, account_type, can_access_setups, can_upload_setups,
          created_at, updated_at)
         VALUES (?, ?, ?, ?, 'admin', 0, 1, ?, 1, ?, 'administrator', 1, 1, ?, ?)`,
      )
      .run(
        adminId,
        'admin-setups@candemor.test',
        'Admin Setups',
        await hashPassword('password-admin-123'),
        adminSecret,
        timestamp,
        timestamp,
        timestamp,
      );
    const adminLogin = await jsonRequest(baseUrl, '/api/setup-access/login', {
      method: 'POST',
      body: {
        email: 'admin-setups@candemor.test',
        password: 'password-admin-123',
        mfaCode: totpCode(adminSecret),
      },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.data.account.role, 'admin');
    const adminCookie = sessionCookieFrom(adminLogin.response);
    const adminCsrf = adminLogin.data.csrfToken;

    const emailTemplate = await jsonRequest(
      baseUrl,
      '/api/admin/email-templates/access-invitation',
      { cookie: adminCookie },
    );
    assert.equal(emailTemplate.status, 200);
    assert.equal(emailTemplate.data.template.isCustom, false);
    assert.equal(emailTemplate.data.smtpConfigured, true);
    const customizedTemplate = {
      ...emailTemplate.data.template,
      subjectTemplate: 'Acceso personalizado para {{displayName}}',
    };
    const templateUpdate = await jsonRequest(
      baseUrl,
      '/api/admin/email-templates/access-invitation',
      { method: 'PATCH', cookie: adminCookie, csrf: adminCsrf, body: customizedTemplate },
    );
    assert.equal(templateUpdate.status, 200);
    assert.equal(templateUpdate.data.template.isCustom, true);
    const templatePreview = await jsonRequest(
      baseUrl,
      '/api/admin/email-templates/access-invitation/preview',
      { method: 'POST', cookie: adminCookie, csrf: adminCsrf, body: customizedTemplate },
    );
    assert.equal(templatePreview.status, 200);
    assert.match(templatePreview.data.preview.subject, /Alex Racing/);

    const accessRequest = await jsonRequest(baseUrl, '/api/access/requests', {
      method: 'POST',
      body: { displayName: 'Piloto Invitado', email: 'piloto@candemor.test' },
    });
    assert.equal(accessRequest.status, 202);
    const accessNotificationMessages = sentEmails.filter((message) =>
      /Nueva solicitud de acceso/i.test(message.subject),
    );
    assert.deepEqual(
      new Set(accessNotificationMessages.map((message) => message.to)),
      new Set(['owner@candemor.test', 'admin-setups@candemor.test']),
    );
    assert.equal(accessNotificationMessages.length, 2);
    assert.ok(
      accessNotificationMessages.every(
        (message) =>
          message.html.includes('piloto@candemor.test') &&
          message.html.includes('https://candemor.test/admin/accesos'),
      ),
    );

    const emailCountAfterNewRequest = sentEmails.length;
    const repeatedPendingRequest = await jsonRequest(baseUrl, '/api/access/requests', {
      method: 'POST',
      body: { displayName: 'Piloto Invitado', email: 'piloto@candemor.test' },
    });
    assert.equal(repeatedPendingRequest.status, 202);
    assert.equal(sentEmails.length, emailCountAfterNewRequest);

    app.db.prepare('UPDATE site_settings SET notify_access_requests = 0 WHERE id = 1').run();
    const silentAccessRequest = await jsonRequest(baseUrl, '/api/access/requests', {
      method: 'POST',
      body: { displayName: 'Solicitud silenciosa', email: 'silent@candemor.test' },
    });
    assert.equal(silentAccessRequest.status, 202);
    assert.equal(sentEmails.length, emailCountAfterNewRequest);
    app.db.prepare('DELETE FROM setup_access_requests WHERE email = ?').run('silent@candemor.test');
    app.db.prepare('UPDATE site_settings SET notify_access_requests = 1 WHERE id = 1').run();

    const accessManagement = await jsonRequest(baseUrl, '/api/access/users', {
      cookie: adminCookie,
    });
    assert.equal(accessManagement.status, 200);
    assert.equal(accessManagement.data.requests.length, 1);
    assert.equal(
      accessManagement.data.users.some((user) => user.role === 'owner'),
      true,
    );
    assert.equal(
      accessManagement.data.users.some((user) => user.role === 'admin'),
      true,
    );

    const approval = await jsonRequest(
      baseUrl,
      `/api/access/requests/${accessManagement.data.requests[0].id}/approve`,
      { method: 'POST', cookie: adminCookie, csrf: adminCsrf, body: {} },
    );
    assert.equal(approval.status, 201);
    assert.equal(approval.data.emailDelivery.status, 'sent');
    assert.match(approval.data.invitation.path, /^\/aceptar-invitacion\?token=/);
    const invitationToken = new URL(approval.data.invitation.path, baseUrl).searchParams.get(
      'token',
    );
    const invitationEmail = sentEmails.find(
      (message) =>
        message.to === 'piloto@candemor.test' && /Acceso personalizado/i.test(message.subject),
    );
    assert.ok(invitationEmail);
    assert.match(invitationEmail.subject, /Piloto Invitado/);
    assert.match(invitationEmail.html, /https:\/\/candemor\.test\/aceptar-invitacion\?token=/);
    assert.doesNotMatch(invitationEmail.subject, new RegExp(invitationToken));
    const verified = await jsonRequest(
      baseUrl,
      `/api/access/invitations/verify?token=${encodeURIComponent(invitationToken)}`,
    );
    assert.equal(verified.status, 200);
    assert.equal(verified.data.invitation.email, 'piloto@candemor.test');

    const accepted = await jsonRequest(baseUrl, '/api/access/invitations/accept', {
      method: 'POST',
      body: { token: invitationToken, password: 'password-piloto-123' },
    });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.data.account.role, 'user');
    assert.equal(accepted.data.account.canAccessSetups, false);
    assert.equal(accepted.data.account.canAccessSkins, false);
    assert.equal(accepted.data.account.canUploadSetups, false);
    let userCookie = sessionCookieFrom(accepted.response);
    let userCsrf = accepted.data.csrfToken;

    // La invitación queda consumida al aceptarla (ya no hace falta confirmar TOTP).
    const reusableBeforeMfa = await jsonRequest(
      baseUrl,
      `/api/access/invitations/verify?token=${encodeURIComponent(invitationToken)}`,
    );
    assert.equal(reusableBeforeMfa.status, 404);
    const managementBeforeMfa = await jsonRequest(baseUrl, '/api/access/users', {
      cookie: adminCookie,
    });
    // Las cuentas estándar no necesitan TOTP: aparecen en el listado al aceptar la invitación.
    assert.equal(
      managementBeforeMfa.data.users.some((user) => user.email === 'piloto@candemor.test'),
      true,
    );
    assert.equal(
      managementBeforeMfa.data.requests.some(
        (request) => request.email === 'piloto@candemor.test' && request.status === 'approved',
      ),
      false,
    );

    const acceptedAgain = await jsonRequest(baseUrl, '/api/access/invitations/accept', {
      method: 'POST',
      body: { token: invitationToken, password: 'password-piloto-123' },
    });
    assert.equal(acceptedAgain.status, 404);
    const loggedIn = await jsonRequest(baseUrl, '/api/access/login', {
      method: 'POST',
      body: { email: 'piloto@candemor.test', password: 'password-piloto-123' },
    });
    assert.equal(loggedIn.status, 200);
    userCookie = sessionCookieFrom(loggedIn.response);
    userCsrf = loggedIn.data.csrfToken;

    // Recuperación de contraseña: respuesta idéntica exista o no la cuenta, enlace de un solo uso.
    const emailsBeforeReset = sentEmails.length;
    const unknownForgot = await jsonRequest(baseUrl, '/api/access/password/forgot', {
      method: 'POST',
      body: { email: 'nadie@candemor.test' },
    });
    assert.equal(unknownForgot.status, 202);
    assert.equal(sentEmails.length, emailsBeforeReset);
    const forgot = await jsonRequest(baseUrl, '/api/access/password/forgot', {
      method: 'POST',
      body: { email: 'piloto@candemor.test' },
    });
    assert.equal(forgot.status, 202);
    assert.deepEqual(forgot.data, unknownForgot.data);
    const resetEmail = sentEmails.at(-1);
    assert.equal(sentEmails.length, emailsBeforeReset + 1);
    assert.equal(resetEmail.to, 'piloto@candemor.test');
    const resetToken = /restablecer-contrasena\?token=([A-Za-z0-9_-]+)/.exec(resetEmail.text)?.[1];
    assert.ok(resetToken);
    const resetVerified = await jsonRequest(
      baseUrl,
      `/api/access/password/verify?token=${encodeURIComponent(resetToken)}`,
    );
    assert.equal(resetVerified.status, 200);
    const shortReset = await jsonRequest(baseUrl, '/api/access/password/reset', {
      method: 'POST',
      body: { token: resetToken, password: 'corta' },
    });
    assert.equal(shortReset.status, 422);
    const resetDone = await jsonRequest(baseUrl, '/api/access/password/reset', {
      method: 'POST',
      body: { token: resetToken, password: 'password-nueva-456' },
    });
    assert.equal(resetDone.status, 200);
    const resetReused = await jsonRequest(baseUrl, '/api/access/password/reset', {
      method: 'POST',
      body: { token: resetToken, password: 'password-otra-789' },
    });
    assert.equal(resetReused.status, 404);
    const sessionAfterReset = await jsonRequest(baseUrl, '/api/access/session', {
      cookie: userCookie,
    });
    assert.equal(sessionAfterReset.data.authenticated, false);
    const oldPassword = await jsonRequest(baseUrl, '/api/access/login', {
      method: 'POST',
      body: { email: 'piloto@candemor.test', password: 'password-piloto-123' },
    });
    assert.equal(oldPassword.status, 401);
    const newPassword = await jsonRequest(baseUrl, '/api/access/login', {
      method: 'POST',
      body: { email: 'piloto@candemor.test', password: 'password-nueva-456' },
    });
    assert.equal(newPassword.status, 200);
    // Se devuelve la contraseña original para que el resto del escenario siga igual.
    const forgotAgain = await jsonRequest(baseUrl, '/api/access/password/forgot', {
      method: 'POST',
      body: { email: 'piloto@candemor.test' },
    });
    assert.equal(forgotAgain.status, 202);
    const restoreToken = /restablecer-contrasena\?token=([A-Za-z0-9_-]+)/.exec(
      sentEmails.at(-1).text,
    )?.[1];
    const restored = await jsonRequest(baseUrl, '/api/access/password/reset', {
      method: 'POST',
      body: { token: restoreToken, password: 'password-piloto-123' },
    });
    assert.equal(restored.status, 200);
    const relogin = await jsonRequest(baseUrl, '/api/access/login', {
      method: 'POST',
      body: { email: 'piloto@candemor.test', password: 'password-piloto-123' },
    });
    userCookie = sessionCookieFrom(relogin.response);
    userCsrf = relogin.data.csrfToken;

    // Sin TOTP la cuenta estándar ya puede usar los setups; el segundo factor es opcional.
    const accessWithoutMfa = await jsonRequest(baseUrl, '/api/setups', {
      cookie: userCookie,
    });
    assert.notEqual(accessWithoutMfa.data?.error?.code, 'MFA_SETUP_REQUIRED');
    const userMfa = await jsonRequest(baseUrl, '/api/access/mfa/setup', {
      method: 'POST',
      cookie: userCookie,
      csrf: userCsrf,
      body: {},
    });
    assert.equal(userMfa.status, 200);
    assert.match(userMfa.data.qrCodeDataUrl, /^data:image\/png;base64,/);
    const userMfaConfirm = await jsonRequest(baseUrl, '/api/access/mfa/confirm', {
      method: 'POST',
      cookie: userCookie,
      csrf: userCsrf,
      body: { code: totpCode(userMfa.data.secret) },
    });
    assert.equal(userMfaConfirm.status, 200);
    assert.equal(userMfaConfirm.data.recoveryCodes.length, 8);
    assert.equal(userMfaConfirm.data.emailDelivery.status, 'sent');
    const recoveryEmail = sentEmails.find(
      (message) =>
        message.to === 'piloto@candemor.test' && /códigos de recuperación/i.test(message.subject),
    );
    assert.ok(recoveryEmail);
    assert.ok(userMfaConfirm.data.recoveryCodes.every((code) => recoveryEmail.text.includes(code)));
    const expiredInvitation = await jsonRequest(
      baseUrl,
      `/api/access/invitations/verify?token=${encodeURIComponent(invitationToken)}`,
    );
    assert.equal(expiredInvitation.status, 404);
    const managementAfterMfa = await jsonRequest(baseUrl, '/api/access/users', {
      cookie: adminCookie,
    });
    assert.equal(
      managementAfterMfa.data.users.some((user) => user.email === 'piloto@candemor.test'),
      true,
    );
    assert.equal(
      managementAfterMfa.data.requests.some((request) => request.email === 'piloto@candemor.test'),
      false,
    );
    const duplicateAccountRequest = await jsonRequest(baseUrl, '/api/access/requests', {
      method: 'POST',
      body: { displayName: 'Piloto repetido', email: 'PILOTO@candemor.test' },
    });
    assert.equal(duplicateAccountRequest.status, 409);
    assert.equal(duplicateAccountRequest.data.error.code, 'ACCOUNT_EXISTS');

    const blockedAdmin = await jsonRequest(baseUrl, '/api/admin/dashboard', {
      cookie: userCookie,
    });
    assert.equal(blockedAdmin.status, 403);
    assert.equal(blockedAdmin.data.error.code, 'FORBIDDEN');
    const blockedCreate = await jsonRequest(baseUrl, '/api/setups', {
      method: 'POST',
      cookie: userCookie,
      csrf: userCsrf,
      body: setupInput('Setup bloqueado'),
    });
    assert.equal(blockedCreate.status, 403);
    assert.equal(blockedCreate.data.error.code, 'SETUP_ACCESS_REQUIRED');

    const created = await jsonRequest(baseUrl, '/api/setups', {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: setupInput('Mazda MX-5 · Spa'),
    });
    assert.equal(created.status, 201);
    const setupId = created.data.setup.id;
    assert.equal(created.data.setup.season, 4);
    assert.equal(created.data.setup.week, 12);
    assert.equal(created.data.setup.year, 2026);
    const setupBytes = Buffer.from('[SPRINGS]\nfront=4\nrear=6\n');
    const missingSessionType = await binaryRequest(
      baseUrl,
      `/api/setups/${setupId}/files?fileName=missing-session.sto`,
      {
        cookie: adminCookie,
        csrf: adminCsrf,
        contentType: 'application/octet-stream',
        body: setupBytes,
      },
    );
    assert.equal(missingSessionType.status, 422);
    assert.equal(missingSessionType.data.error.code, 'INVALID_SESSION_TYPE');
    const uploaded = await binaryRequest(
      baseUrl,
      `/api/setups/${setupId}/files?fileName=mazda-spa.sto&sessionType=qualifying&notes=Versi%C3%B3n+estable&retentionDays=90`,
      {
        cookie: adminCookie,
        csrf: adminCsrf,
        contentType: 'application/octet-stream',
        body: setupBytes,
      },
    );
    assert.equal(uploaded.status, 201);
    assert.equal(uploaded.data.file.sessionType, 'qualifying');
    assert.equal(uploaded.data.file.retentionDays, 90);
    assert.equal(existsSync(join(setupDir, setupId, `${uploaded.data.file.id}.sto`)), true);

    const uploadedRaceSafe = await binaryRequest(
      baseUrl,
      `/api/setups/${setupId}/files?fileName=mazda-spa-race-safe.sto&sessionType=race_safe&retentionDays=90`,
      {
        cookie: adminCookie,
        csrf: adminCsrf,
        contentType: 'application/octet-stream',
        body: Buffer.from('[SPRINGS]\nfront=3\nrear=5\n'),
      },
    );
    assert.equal(uploadedRaceSafe.status, 201);
    assert.equal(uploadedRaceSafe.data.file.versionNumber, 2);
    assert.equal(uploadedRaceSafe.data.file.sessionType, 'race_safe');
    assert.deepEqual(
      new Set(uploadedRaceSafe.data.setup.files.map((file) => file.sessionType)),
      new Set(['qualifying', 'race_safe']),
    );
    const removedRaceSafe = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/files/${uploadedRaceSafe.data.file.id}`,
      { method: 'DELETE', cookie: adminCookie, csrf: adminCsrf },
    );
    assert.equal(removedRaceSafe.status, 204);

    const updated = await jsonRequest(baseUrl, `/api/setups/${setupId}`, {
      method: 'PATCH',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {
        ...setupInput('Mazda MX-5 · Spa actualizado'),
        description: 'Ajustado después de probar la primera versión.',
        updatedAt: uploadedRaceSafe.data.setup.updatedAt,
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.setup.title, 'Mazda MX-5 · Spa actualizado');

    const published = await jsonRequest(baseUrl, `/api/setups/${setupId}/publish`, {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {},
    });
    assert.equal(published.status, 200);
    assert.equal(published.data.setup.status, 'published');

    const archived = await jsonRequest(baseUrl, `/api/setups/${setupId}/archive`, {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {},
    });
    assert.equal(archived.status, 200);
    assert.equal(archived.data.setup.status, 'archived');
    const republished = await jsonRequest(baseUrl, `/api/setups/${setupId}/publish`, {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {},
    });
    assert.equal(republished.status, 200);

    const anonymousCatalog = await jsonRequest(baseUrl, '/api/setups');
    assert.equal(anonymousCatalog.status, 401);

    const managedUser = (
      await jsonRequest(baseUrl, '/api/access/users', { cookie: adminCookie })
    ).data.users.find((user) => user.email === 'piloto@candemor.test');
    assert.equal(managedUser.canAccessSetups, false);
    assert.equal(managedUser.canAccessSkins, false);
    const setupReader = await jsonRequest(baseUrl, `/api/access/users/${managedUser.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: { canAccessSkins: false, canAccessSetups: true, canUploadSetups: false },
    });
    assert.equal(setupReader.status, 200);
    assert.equal(setupReader.data.user.canAccessSetups, true);
    assert.equal(setupReader.data.user.canUploadSetups, false);

    const userCatalog = await jsonRequest(baseUrl, '/api/setups', { cookie: userCookie });
    assert.equal(userCatalog.status, 200);
    assert.equal(userCatalog.data.setups.length, 1);
    assert.equal(userCatalog.data.setups[0].title, 'Mazda MX-5 · Spa actualizado');
    const downloaded = await rawRequest(
      baseUrl,
      `/api/setups/${setupId}/files/${uploaded.data.file.id}/download`,
      { cookie: userCookie },
    );
    assert.equal(downloaded.status, 200);
    assert.deepEqual(downloaded.body, setupBytes);
    assert.match(downloaded.response.headers.get('content-disposition'), /mazda-spa\.sto/);
    const packageDownload = await rawRequest(baseUrl, `/api/setups/${setupId}/package/download`, {
      cookie: userCookie,
    });
    assert.equal(packageDownload.status, 200);
    assert.equal(packageDownload.response.headers.get('content-type'), 'application/zip');
    assert.match(packageDownload.response.headers.get('content-disposition'), /\.zip/);
    assert.deepEqual(packageDownload.body.subarray(0, 2), Buffer.from('PK'));
    assert.equal(packageDownload.body.includes(Buffer.from('mazda-spa.sto')), true);
    assert.equal(
      app.db
        .prepare('SELECT download_count FROM setup_files WHERE id = ?')
        .get(uploaded.data.file.id).download_count,
      2,
    );
    const anonymousDownload = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/files/${uploaded.data.file.id}/download`,
    );
    assert.equal(anonymousDownload.status, 401);
    const anonymousPackageDownload = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/package/download`,
    );
    assert.equal(anonymousPackageDownload.status, 401);

    assert.equal(managedUser.canAccessSkins, false);
    const blockedSkins = await jsonRequest(baseUrl, '/api/skins', { cookie: userCookie });
    assert.equal(blockedSkins.status, 403);
    assert.equal(blockedSkins.data.error.code, 'SKIN_ACCESS_REQUIRED');

    const skinDraft = await jsonRequest(baseUrl, '/api/admin/skins', {
      method: 'POST',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: {
        carName: 'Mazda MX-5 Cup',
        imageUrl: '/uploads/mazda-skin.webp',
        imageAlt: 'Mazda MX-5 con la skin de Candemor',
        targetUrl: 'https://example.com/skins/mazda-mx5',
        displayOrder: 0,
        status: 'draft',
      },
    });
    assert.equal(skinDraft.status, 201);
    const publishedSkin = await jsonRequest(
      baseUrl,
      `/api/admin/skins/${skinDraft.data.skin.id}/publish`,
      { method: 'POST', cookie: adminCookie, csrf: adminCsrf, body: {} },
    );
    assert.equal(publishedSkin.status, 200);
    assert.equal(publishedSkin.data.skin.status, 'published');

    const contributor = await jsonRequest(baseUrl, `/api/access/users/${managedUser.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: { canAccessSkins: true, canAccessSetups: true, canUploadSetups: true },
    });
    assert.equal(contributor.status, 200);
    assert.equal(contributor.data.user.canAccessSkins, true);
    assert.equal(contributor.data.user.canUploadSetups, true);

    // Aplicación de Setups: la sube administración y la descargan las cuentas con acceso.
    const noApp = await jsonRequest(baseUrl, '/api/setups/app', { cookie: userCookie });
    assert.equal(noApp.data.app, null);
    const appBytes = Buffer.from('MZ-fake-installer-bytes');
    const putApp = (cookie, csrf, fileName) =>
      fetch(`${baseUrl}/api/admin/setups-app?fileName=${encodeURIComponent(fileName)}`, {
        method: 'PUT',
        headers: {
          Cookie: cookie,
          'X-CSRF-Token': csrf,
          'Content-Type': 'application/octet-stream',
        },
        body: appBytes,
      });
    assert.equal((await putApp(userCookie, userCsrf, 'SetupsApp.exe')).status, 403);
    assert.equal((await putApp(adminCookie, adminCsrf, 'virus.js')).status, 415);
    const uploadedApp = await putApp(adminCookie, adminCsrf, 'SetupsApp.exe');
    assert.equal(uploadedApp.status, 201);
    const appInfo = await jsonRequest(baseUrl, '/api/setups/app', { cookie: userCookie });
    assert.equal(appInfo.data.app.fileName, 'SetupsApp.exe');
    assert.equal(appInfo.data.app.byteSize, appBytes.length);
    const appDownload = await rawRequest(baseUrl, '/api/setups/app/download', {
      cookie: userCookie,
    });
    assert.equal(appDownload.status, 200);
    assert.deepEqual(appDownload.body, appBytes);
    const appAnonymous = await rawRequest(baseUrl, '/api/setups/app/download');
    assert.equal(appAnonymous.status, 401);
    const removedApp = await jsonRequest(baseUrl, '/api/admin/setups-app', {
      method: 'DELETE',
      cookie: adminCookie,
      csrf: adminCsrf,
    });
    assert.equal(removedApp.status, 204);
    const goneApp = await jsonRequest(baseUrl, '/api/setups/app', { cookie: userCookie });
    assert.equal(goneApp.data.app, null);

    const userSkins = await jsonRequest(baseUrl, '/api/skins', { cookie: userCookie });
    assert.equal(userSkins.status, 200);
    assert.equal(userSkins.data.skins[0].carName, 'Mazda MX-5 Cup');
    assert.equal(userSkins.data.skins[0].targetUrl, 'https://example.com/skins/mazda-mx5');

    const refreshedUserSession = await jsonRequest(baseUrl, '/api/setup-access/session', {
      cookie: userCookie,
    });
    assert.equal(refreshedUserSession.data.account.canUploadSetups, true);
    const contributorDraft = await jsonRequest(baseUrl, '/api/setups', {
      method: 'POST',
      cookie: userCookie,
      csrf: userCsrf,
      body: setupInput('Borrador del piloto'),
    });
    assert.equal(contributorDraft.status, 201);
    const contributorUpload = await binaryRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/files?fileName=pilot.sto&sessionType=wet`,
      { cookie: userCookie, csrf: userCsrf, body: Buffer.from('pilot setup') },
    );
    assert.equal(contributorUpload.status, 201);
    assert.equal(contributorUpload.data.file.retentionDays, 30);
    assert.equal(contributorUpload.data.file.canUpdateRetention, true);
    assert.equal(contributorUpload.data.file.canDelete, true);
    const administratorVersionInContributorSetup = await binaryRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/files?fileName=admin-version.sto&sessionType=race`,
      { cookie: adminCookie, csrf: adminCsrf, body: Buffer.from('admin setup version') },
    );
    assert.equal(administratorVersionInContributorSetup.status, 201);
    assert.equal(administratorVersionInContributorSetup.data.file.retentionDays, 30);
    const contributorPublish = await jsonRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/publish`,
      { method: 'POST', cookie: userCookie, csrf: userCsrf, body: {} },
    );
    assert.equal(contributorPublish.status, 200);
    assert.equal(contributorPublish.data.setup.status, 'published');
    assert.equal(contributorPublish.data.setup.canDelete, true);

    const contributorRetention = await jsonRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/files/${contributorUpload.data.file.id}/retention`,
      {
        method: 'PATCH',
        cookie: userCookie,
        csrf: userCsrf,
        body: { retentionDays: 365 },
      },
    );
    assert.equal(contributorRetention.status, 200);
    assert.equal(contributorRetention.data.file.retentionDays, 365);

    const contributorCannotChangeAdministratorsVersion = await jsonRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/files/${administratorVersionInContributorSetup.data.file.id}/retention`,
      {
        method: 'PATCH',
        cookie: userCookie,
        csrf: userCsrf,
        body: { retentionDays: 30 },
      },
    );
    assert.equal(contributorCannotChangeAdministratorsVersion.status, 403);
    const contributorCannotDeleteAdministratorsVersion = await jsonRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/files/${administratorVersionInContributorSetup.data.file.id}`,
      { method: 'DELETE', cookie: userCookie, csrf: userCsrf },
    );
    assert.equal(contributorCannotDeleteAdministratorsVersion.status, 403);

    const contributorCannotChangeAnotherVersion = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/files/${uploaded.data.file.id}/retention`,
      {
        method: 'PATCH',
        cookie: userCookie,
        csrf: userCsrf,
        body: { retentionDays: 30 },
      },
    );
    assert.equal(contributorCannotChangeAnotherVersion.status, 403);
    const contributorCannotDeleteAnotherVersion = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/files/${uploaded.data.file.id}`,
      { method: 'DELETE', cookie: userCookie, csrf: userCsrf },
    );
    assert.equal(contributorCannotDeleteAnotherVersion.status, 403);

    const contributorCannotPublishAnotherSetup = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/publish`,
      { method: 'POST', cookie: userCookie, csrf: userCsrf, body: {} },
    );
    assert.equal(contributorCannotPublishAnotherSetup.status, 403);
    const contributorCannotDeleteAnotherSetup = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}`,
      { method: 'DELETE', cookie: userCookie, csrf: userCsrf },
    );
    assert.equal(contributorCannotDeleteAnotherSetup.status, 403);

    const deletedContributorVersion = await jsonRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}/files/${contributorUpload.data.file.id}`,
      { method: 'DELETE', cookie: userCookie, csrf: userCsrf },
    );
    assert.equal(deletedContributorVersion.status, 204);
    assert.equal(
      app.db.prepare('SELECT status FROM setups WHERE id = ?').get(contributorDraft.data.setup.id)
        .status,
      'published',
    );

    const deletedContributorSetup = await jsonRequest(
      baseUrl,
      `/api/setups/${contributorDraft.data.setup.id}`,
      { method: 'DELETE', cookie: userCookie, csrf: userCsrf },
    );
    assert.equal(deletedContributorSetup.status, 204);

    const filePath = join(setupDir, setupId, `${uploaded.data.file.id}.sto`);
    app.db
      .prepare('UPDATE setup_files SET expires_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 60_000).toISOString(), uploaded.data.file.id);
    const expiredDownload = await jsonRequest(
      baseUrl,
      `/api/setups/${setupId}/files/${uploaded.data.file.id}/download`,
      { cookie: userCookie },
    );
    assert.equal(expiredDownload.status, 410);
    assert.equal(await runSetupCleanup(app.db, setupDir), 1);
    assert.equal(existsSync(filePath), false);
    assert.equal(
      app.db.prepare('SELECT status FROM setups WHERE id = ?').get(setupId).status,
      'expired',
    );

    const revoked = await jsonRequest(baseUrl, `/api/setup-access/users/${managedUser.id}`, {
      method: 'PATCH',
      cookie: adminCookie,
      csrf: adminCsrf,
      body: { canAccessSetups: false, canUploadSetups: false },
    });
    assert.equal(revoked.status, 200);
    const revokedSession = await jsonRequest(baseUrl, '/api/setup-access/session', {
      cookie: userCookie,
    });
    assert.equal(revokedSession.data.authenticated, false);
    const managementAfterRevoke = await jsonRequest(baseUrl, '/api/setup-access/users', {
      cookie: adminCookie,
    });
    assert.equal(
      managementAfterRevoke.data.users.some(
        (user) => user.email === 'piloto@candemor.test' && !user.canAccessSetups,
      ),
      true,
    );
    const revokedAccount = await jsonRequest(
      baseUrl,
      `/api/access/users/${managedUser.id}/revoke`,
      { method: 'POST', cookie: adminCookie, csrf: adminCsrf, body: {} },
    );
    assert.equal(revokedAccount.status, 200);
    assert.equal(revokedAccount.data.user.active, false);
    const invalidatedAccessSession = await jsonRequest(baseUrl, '/api/access/session', {
      cookie: userCookie,
    });
    assert.equal(invalidatedAccessSession.data.authenticated, false);
    const restoredAccount = await jsonRequest(
      baseUrl,
      `/api/access/users/${managedUser.id}/restore`,
      { method: 'POST', cookie: adminCookie, csrf: adminCsrf, body: {} },
    );
    assert.equal(restoredAccount.status, 200);
    assert.equal(restoredAccount.data.user.active, true);
    const manualReset = await jsonRequest(
      baseUrl,
      `/api/access/users/${managedUser.id}/password-reset`,
      {
        method: 'POST',
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {},
      },
    );
    assert.equal(manualReset.status, 201);
    assert.ok(manualReset.data.reset.path.startsWith('/restablecer-contrasena?token='));
    const manualToken = new URL(manualReset.data.reset.path, baseUrl).searchParams.get('token');
    const manualVerified = await jsonRequest(
      baseUrl,
      `/api/access/password/verify?token=${encodeURIComponent(manualToken)}`,
    );
    assert.equal(manualVerified.status, 200);
    const protectedManualReset = await jsonRequest(
      baseUrl,
      `/api/access/users/${adminId}/password-reset`,
      {
        method: 'POST',
        cookie: adminCookie,
        csrf: adminCsrf,
        body: {},
      },
    );
    assert.equal(protectedManualReset.status, 422);
    assert.equal(protectedManualReset.data.error.code, 'ADMIN_PROTECTED');
    const protectedAdministrator = await jsonRequest(baseUrl, `/api/access/users/${adminId}`, {
      method: 'DELETE',
      cookie: adminCookie,
      csrf: adminCsrf,
    });
    assert.equal(protectedAdministrator.status, 422);
    assert.equal(protectedAdministrator.data.error.code, 'ADMIN_PROTECTED');
    const deletedAccount = await jsonRequest(baseUrl, `/api/access/users/${managedUser.id}`, {
      method: 'DELETE',
      cookie: adminCookie,
      csrf: adminCsrf,
    });
    assert.equal(deletedAccount.status, 204);
    assert.equal(
      app.db
        .prepare('SELECT COUNT(*) AS count FROM admin_profiles WHERE id = ?')
        .get(managedUser.id).count,
      0,
    );
    const deletedAccountSession = await jsonRequest(baseUrl, '/api/access/session', {
      cookie: userCookie,
    });
    assert.equal(deletedAccountSession.data.authenticated, false);
    const requestAfterDeletion = await jsonRequest(baseUrl, '/api/access/requests', {
      method: 'POST',
      body: { displayName: 'Piloto Nuevo', email: 'piloto@candemor.test' },
    });
    assert.equal(requestAfterDeletion.status, 202);
    assert.equal(
      app.db.prepare("SELECT COUNT(*) AS count FROM audit_log WHERE action LIKE 'access.%'").get()
        .count >= 5,
      true,
    );
  } finally {
    await app.close();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

function setupInput(title) {
  return {
    title,
    simulator: 'iRacing',
    car: 'Mazda MX-5',
    track: 'Spa-Francorchamps',
    configuration: 'Grand Prix',
    season: 4,
    week: 12,
    year: 2026,
    description: 'Setup estable para carrera.',
    tags: ['baseline', 'race'],
  };
}

function listen(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', resolveListen);
  });
}

async function jsonRequest(baseUrl, path, options = {}) {
  const headers = { Accept: 'application/json' };
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.csrf) headers['X-CSRF-Token'] = options.csrf;
  const response = await fetch(`${baseUrl}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { response, status: response.status, data: text ? JSON.parse(text) : null };
}

async function binaryRequest(baseUrl, path, options = {}) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': options.contentType ?? 'application/octet-stream',
  };
  if (options.cookie) headers.Cookie = options.cookie;
  if (options.csrf) headers['X-CSRF-Token'] = options.csrf;
  const response = await fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers,
    body: options.body,
  });
  const text = await response.text();
  return { response, status: response.status, data: text ? JSON.parse(text) : null };
}

async function rawRequest(baseUrl, path, options = {}) {
  const headers = {};
  if (options.cookie) headers.Cookie = options.cookie;
  const response = await fetch(`${baseUrl}${path}`, { headers });
  return { response, status: response.status, body: Buffer.from(await response.arrayBuffer()) };
}

function sessionCookieFrom(response) {
  const cookie = response.headers.get('set-cookie');
  assert(cookie);
  return cookie.split(';', 1)[0];
}
