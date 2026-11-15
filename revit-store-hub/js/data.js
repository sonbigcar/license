/**
 * ==============================================================================
 * REVIT BIM STORE - DATA STORE & SUPABASE REPOSITORY ADAPTER
 * Hỗ trợ Revit Tools, Revit Family, Project Templates, Video Reviews & Admin CRUD
 * ==============================================================================
 */

/**
 * ==============================================================================
 * BATCH SYNC MANAGER & ANTI-CONGESTION QUEUE (HÀNG ĐỢI ĐỆM CHỐNG NGHẼN)
 * Gom các thao tác trong 15s thành 1 lần cập nhật (15-Second Debounce Window)
 * Bảo vệ:
 * 1. Mutex Single-Flight Lock: Chỉ 1 tiến trình đồng bộ chạy một thời điểm.
 * 2. Atomic Commit: Gom toàn bộ giấy phép xóa & sửa thành 1 commit duy nhất (không xung đột SHA, không 409).
 * 3. Sequential Queue for GitHub Issues: Nghỉ 800ms giữa mỗi request, thử lại Exponential Backoff khi 403/429.
 * 4. Tombstone Registry: Ngăn chặn Background Polling hồi sinh dữ liệu đã xóa.
 * ==============================================================================
 */
class BatchSyncManager {
  constructor(dataStore) {
    this.dataStore = dataStore;
    this.STORAGE_KEY = 'revit_hub_batch_sync_v1';
    this.TOMBSTONE_LIC_KEY = 'revit_hub_tombstone_licenses';
    this.TOMBSTONE_ACC_KEY = 'revit_hub_tombstone_accounts';

    this.pendingLicenseDeletions = new Set();
    this.pendingLicenseUpdates = new Map();
    this.pendingAccountDeletions = new Set();
    this.pendingAccountUpdates = new Map();

    this.deletedLicenseTombstones = new Set();
    this.deletedAccountTombstones = new Set();

    this.batchTimer = null;
    this.countdownTimer = null;
    this.flushDeadline = 0;
    this.isSyncing = false;
    this.listeners = [];

    this.loadPersistedState();

    if (typeof document !== 'undefined') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => this.initUiElements());
      } else {
        setTimeout(() => this.initUiElements(), 100);
      }
    }
  }

  loadPersistedState() {
    try {
      const rawLicTombs = localStorage.getItem(this.TOMBSTONE_LIC_KEY);
      if (rawLicTombs) {
        JSON.parse(rawLicTombs).forEach(k => this.deletedLicenseTombstones.add(k));
      }
      const rawAccTombs = localStorage.getItem(this.TOMBSTONE_ACC_KEY);
      if (rawAccTombs) {
        JSON.parse(rawAccTombs).forEach(k => this.deletedAccountTombstones.add(k));
      }

      const rawQueue = localStorage.getItem(this.STORAGE_KEY);
      if (rawQueue) {
        const parsed = JSON.parse(rawQueue);
        (parsed.licenseDeletions || []).forEach(k => this.pendingLicenseDeletions.add(k));
        (parsed.licenseUpdates || []).forEach(lic => {
          if (lic && lic.license_key) this.pendingLicenseUpdates.set(lic.license_key.trim().toUpperCase(), lic);
        });
        (parsed.accountDeletions || []).forEach(num => this.pendingAccountDeletions.add(num));
        (parsed.accountUpdates || []).forEach(acc => {
          if (acc) this.pendingAccountUpdates.set(acc.id || acc.email, acc);
        });

        if (this.getPendingCount() > 0) {
          this.scheduleBatchFlush(5000);
        }
      }
    } catch (e) {
      console.warn('[BatchSync] Lỗi nạp trạng thái hàng đợi:', e);
    }
  }

  persistState() {
    try {
      localStorage.setItem(this.TOMBSTONE_LIC_KEY, JSON.stringify(Array.from(this.deletedLicenseTombstones)));
      localStorage.setItem(this.TOMBSTONE_ACC_KEY, JSON.stringify(Array.from(this.deletedAccountTombstones)));
      const queueData = {
        licenseDeletions: Array.from(this.pendingLicenseDeletions),
        licenseUpdates: Array.from(this.pendingLicenseUpdates.values()),
        accountDeletions: Array.from(this.pendingAccountDeletions),
        accountUpdates: Array.from(this.pendingAccountUpdates.values()),
        updatedAt: new Date().toISOString()
      };
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(queueData));
    } catch (e) {
      console.warn('[BatchSync] Lỗi lưu trạng thái hàng đợi:', e);
    }
  }

  hasPendingSync() {
    return this.isSyncing || this.getPendingCount() > 0;
  }

  getPendingCount() {
    return (
      this.pendingLicenseDeletions.size +
      this.pendingLicenseUpdates.size +
      this.pendingAccountDeletions.size +
      this.pendingAccountUpdates.size
    );
  }

  isLicenseDeleted(keyOrId) {
    if (!keyOrId) return false;
    const norm = String(keyOrId).trim().toUpperCase();
    return this.deletedLicenseTombstones.has(norm) || this.pendingLicenseDeletions.has(norm);
  }

  isAccountDeleted(accountId, issueNumber) {
    if (accountId && this.deletedAccountTombstones.has(String(accountId))) return true;
    if (issueNumber && (this.deletedAccountTombstones.has(String(issueNumber)) || this.pendingAccountDeletions.has(Number(issueNumber)))) return true;
    return false;
  }

  recordLicenseTombstone(keyOrId) {
    if (!keyOrId) return;
    const norm = String(keyOrId).trim().toUpperCase();
    this.deletedLicenseTombstones.add(norm);
    this.persistState();
  }

  recordAccountTombstone(idOrIssue) {
    if (!idOrIssue) return;
    this.deletedAccountTombstones.add(String(idOrIssue));
    this.persistState();
  }

  /**
   * Gom các thao tác xóa License vào hàng đợi đệm 15 giây
   */
  queueLicenseBatchDeletion(keysOrIds) {
    if (!Array.isArray(keysOrIds)) keysOrIds = [keysOrIds];
    const allLicenses = this.dataStore.getLicenses();

    keysOrIds.forEach(item => {
      if (!item) return;
      const raw = String(item).trim().toUpperCase();
      const matched = allLicenses.find(l => 
        (l.id && String(l.id).trim().toUpperCase() === raw) ||
        (l.license_key && String(l.license_key).trim().toUpperCase() === raw)
      );

      const licKey = matched ? matched.license_key.trim().toUpperCase() : raw;
      const licId = matched ? String(matched.id).trim().toUpperCase() : raw;

      this.deletedLicenseTombstones.add(licKey);
      this.deletedLicenseTombstones.add(licId);
      this.pendingLicenseDeletions.add(licKey);
      this.pendingLicenseUpdates.delete(licKey);

      // Xóa ngay lập tức khỏi bộ nhớ local để giao diện phản hồi 0ms
      this.dataStore.deleteLicense(licId);
      this.dataStore.deleteLicense(licKey);
    });

    this.persistState();
    this.scheduleBatchFlush(15000);
    this.notifyListeners();
  }

  /**
   * Gom thao tác cập nhật License vào hàng đợi đệm 15 giây
   */
  queueLicenseUpdate(lic) {
    if (!lic || !lic.license_key) return;
    const key = lic.license_key.trim().toUpperCase();
    const id = lic.id ? String(lic.id).trim().toUpperCase() : null;

    this.deletedLicenseTombstones.delete(key);
    if (id) this.deletedLicenseTombstones.delete(id);
    this.pendingLicenseDeletions.delete(key);
    // Lưu bản sao để mỗi lần sửa là 1 phiên bản riêng (không bị mất nếu sửa tiếp trong lúc đang đồng bộ)
    this.pendingLicenseUpdates.set(key, { ...lic });

    this.persistState();
    this.scheduleBatchFlush(15000);
    this.notifyListeners();
  }

  /**
   * Gom thao tác xóa tài khoản vào hàng đợi đệm 15 giây
   */
  queueAccountDeletion(accountId, issueNumber = null) {
    if (!accountId && !issueNumber) return;
    if (accountId) this.deletedAccountTombstones.add(String(accountId));
    if (issueNumber) {
      const num = Number(issueNumber);
      this.deletedAccountTombstones.add(String(num));
      this.pendingAccountDeletions.add(num);
    }
    if (accountId) {
      this.pendingAccountUpdates.delete(accountId);
    }

    this.persistState();
    this.scheduleBatchFlush(15000);
    this.notifyListeners();
  }

  /**
   * Gom thao tác cập nhật tài khoản vào hàng đợi đệm 15 giây
   */
  queueAccountUpdate(account) {
    if (!account) return;
    const accKey = account.id || account.email;
    this.pendingAccountUpdates.set(accKey, account);

    this.persistState();
    this.scheduleBatchFlush(15000);
    this.notifyListeners();
  }

  /**
   * Đặt lịch gom đợt xả hàng (Debounce 15 giây)
   */
  scheduleBatchFlush(delayMs = 15000) {
    this.flushDeadline = Date.now() + delayMs;

    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
    }
    this.batchTimer = setTimeout(() => {
      this.processBatchFlush();
    }, delayMs);

    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
    }
    this.countdownTimer = setInterval(() => {
      this.tickCountdown();
    }, 1000);

    this.tickCountdown();
  }

  tickCountdown() {
    const count = this.getPendingCount();
    if (count === 0 && !this.isSyncing) {
      this.hideBanner();
      if (this.countdownTimer) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
      }
      return;
    }

    if (this.isSyncing) {
      return;
    }

    const remainingSec = Math.max(0, Math.ceil((this.flushDeadline - Date.now()) / 1000));
    this.updateBannerUi({
      icon: '⏳',
      title: `Đang gom ${count} thao tác cập nhật`,
      subtitle: `Sẽ đồng bộ lên máy chủ sau ${remainingSec}s...`,
      btnText: 'Đồng bộ ngay',
      showBtn: true,
      pulse: true
    });
    this.notifyListeners();
  }

  /**
   * Kích hoạt đồng bộ ngay lập tức không cần đợi hết 15 giây
   */
  async flushBatchNow() {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    await this.processBatchFlush();
  }

  /**
   * TIẾN TRÌNH THỰC THI ĐỒNG BỘ CHỐNG NGHẼN (MUTEX SINGLE-FLIGHT LOCK)
   */
  async processBatchFlush() {
    if (this.isSyncing) {
      console.log('[Anti-Congestion] Đang có tiến trình đồng bộ chạy, yêu cầu xếp hàng...');
      return;
    }

    const totalCount = this.getPendingCount();
    if (totalCount === 0) {
      this.hideBanner();
      return;
    }

    this.isSyncing = true;
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }

    this.updateBannerUi({
      icon: '🔄',
      title: `Đang đồng bộ ${totalCount} thao tác lên máy chủ...`,
      subtitle: 'Hàng đợi chống nghẽn đang thực thi',
      showBtn: false,
      pulse: true
    });
    this.notifyListeners();

    try {
      const licDeletions = Array.from(this.pendingLicenseDeletions);
      const licUpdates = Array.from(this.pendingLicenseUpdates.values());
      const accDeletions = Array.from(this.pendingAccountDeletions);
      const accUpdates = Array.from(this.pendingAccountUpdates.values());

      // ------------------------------------------------------------------------
      // BƯỚC 1: ĐỒNG BỘ ATOMIC 1 COMMIT DUY NHẤT CHO KHO LICENSES VAULT
      // ------------------------------------------------------------------------
      if (licDeletions.length > 0 || licUpdates.length > 0) {
        this.updateBannerUi({
          icon: '🔄',
          title: `Đồng bộ kho giấy phép (${licDeletions.length} xóa, ${licUpdates.length} cập nhật)...`,
          subtitle: 'Gom thành 1 commit nguyên tử duy nhất lên GitHub & Cloud',
          showBtn: false
        });

        const vaultResult = await this.dataStore.syncLicensesVaultBatchToGitHub(licUpdates, licDeletions);
        if (!vaultResult || !vaultResult.success) {
          // GIỮ NGUYÊN hàng đợi để thử lại — trước đây lỗi bị bỏ qua và thay đổi của Admin bị mất
          throw new Error((vaultResult && vaultResult.message) || 'Ghi kho giấy phép lên GitHub thất bại');
        }

        if (licDeletions.length > 0) {
          const batchDelPayload = { license_keys: licDeletions };
          try {
            await fetch('https://revit-store-api.revit-store-hub.workers.dev/api/v1/license/batch-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${(window.dataStore && window.dataStore.authToken) ? window.dataStore.authToken() : ''}` },
              body: JSON.stringify(batchDelPayload)
            });
          } catch(e) {}
          try {
            await fetch('/api/v1/license/batch-delete', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(batchDelPayload)
            });
          } catch(e) {}
        }

        if (licUpdates.length > 0) {
          for (const lic of licUpdates) {
            try {
              fetch('https://revit-store-api.revit-store-hub.workers.dev/api/v1/license/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${(window.dataStore && window.dataStore.authToken) ? window.dataStore.authToken() : ''}` },
                body: JSON.stringify(lic)
              }).catch(() => {});
              fetch('/api/v1/license/sync', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(lic)
              }).catch(() => {});
            } catch(e) {}
          }
        }

        licDeletions.forEach(k => this.pendingLicenseDeletions.delete(k));
        licUpdates.forEach(l => {
          if (!l || !l.license_key) return;
          const k = l.license_key.trim().toUpperCase();
          // Chỉ xóa khỏi hàng đợi nếu Admin không sửa tiếp license này trong lúc đang đồng bộ
          if (this.pendingLicenseUpdates.get(k) === l) this.pendingLicenseUpdates.delete(k);
        });
        this.persistState();
      }

      // ------------------------------------------------------------------------
      // BƯỚC 2: HÀNG ĐỢI TUẦN TỰ CHỐNG NGHẼN CHO TÀI KHOẢN (GITHUB ISSUES)
      // Nghỉ 800ms giữa mỗi request + Exponential backoff nếu gặp Rate Limit
      // ------------------------------------------------------------------------
      if (accDeletions.length > 0) {
        for (let i = 0; i < accDeletions.length; i++) {
          const issueNum = accDeletions[i];
          this.updateBannerUi({
            icon: '🔄',
            title: `Đang xóa tài khoản #${issueNum} (${i + 1}/${accDeletions.length})...`,
            subtitle: 'Hàng đợi chống nghẽn bảo vệ Rate Limit',
            showBtn: false
          });

          await this.deleteAccountIssueWithBackoff(issueNum);
          this.pendingAccountDeletions.delete(issueNum);
          this.persistState();

          if (i < accDeletions.length - 1) {
            await new Promise(r => setTimeout(r, 800));
          }
        }
      }

      if (accUpdates.length > 0) {
        for (let i = 0; i < accUpdates.length; i++) {
          const acc = accUpdates[i];
          this.updateBannerUi({
            icon: '🔄',
            title: `Đang lưu tài khoản ${acc.email} (${i + 1}/${accUpdates.length})...`,
            subtitle: 'Hàng đợi chống nghẽn',
            showBtn: false
          });

          await this.dataStore.syncAccountToGitHub(acc);
          this.pendingAccountUpdates.delete(acc.id || acc.email);
          this.persistState();

          if (i < accUpdates.length - 1) {
            await new Promise(r => setTimeout(r, 800));
          }
        }
      }

      // ------------------------------------------------------------------------
      // BƯỚC 3: HOÀN TẤT & THÔNG BÁO THÀNH CÔNG
      // ------------------------------------------------------------------------
      this.updateBannerUi({
        icon: '✅',
        title: 'Đã đồng bộ thành công lên máy chủ!',
        subtitle: `Hoàn tất xử lý ${totalCount} thay đổi an toàn tuyệt đối`,
        showBtn: false,
        pulse: false
      });

      setTimeout(() => {
        if (!this.hasPendingSync()) {
          this.hideBanner();
        }
      }, 3500);

      if (window.adminPanel && typeof window.adminPanel.render === 'function') {
        window.adminPanel.render();
      }
      if (window.storeApp && typeof window.storeApp.renderUserLicenses === 'function') {
        window.storeApp.renderUserLicenses();
      }

    } catch (err) {
      console.error('[Anti-Congestion] Lỗi trong quá trình xả hàng đợi:', err);
      this.updateBannerUi({
        icon: '⚠️',
        title: 'Gặp sự cố kết nối, sẽ tự động thử lại sau',
        subtitle: err.message,
        btnText: 'Thử lại ngay',
        showBtn: true,
        pulse: false
      });
      this.scheduleBatchFlush(10000);
    } finally {
      this.isSyncing = false;
      this.persistState();
      this.notifyListeners();

      if (this.getPendingCount() > 0) {
        this.scheduleBatchFlush(15000);
      }
    }
  }

  async deleteAccountIssueWithBackoff(issueNumber, maxRetries = 3) {
    const { owner, repo, token } = this.dataStore.GITHUB_CONFIG;
    if (!token || !issueNumber) return false;

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const res = await fetch(`${this.dataStore.GH_PROXY}/issues/${issueNumber}`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${this.dataStore.authToken()}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            title: `[ACCOUNT DELETED] #${issueNumber}`,
            state: 'closed',
            state_reason: 'not_planned'
          })
        });

        if (res.ok) return true;

        if (res.status === 403 || res.status === 429) {
          const retryAfter = res.headers.get('Retry-After');
          const waitMs = retryAfter ? parseInt(retryAfter, 10) * 1000 : Math.pow(2, attempt) * 1500;
          console.warn(`[Anti-Congestion] GitHub Rate Limit trên issue #${issueNumber}, đợi ${waitMs}ms trước khi thử lại...`);
          await new Promise(r => setTimeout(r, waitMs));
          continue;
        }

        if (res.status === 404) return true;
      } catch (e) {
        console.warn(`[Anti-Congestion] Thử lại xóa issue #${issueNumber} lần ${attempt}:`, e.message);
        await new Promise(r => setTimeout(r, 1200));
      }
    }
    return false;
  }

  initUiElements() {
    if (typeof document === 'undefined') return;
    let banner = document.getElementById('batchSyncBanner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'batchSyncBanner';
      banner.className = 'batch-sync-banner hidden';
      banner.innerHTML = `
        <div class="batch-sync-icon" id="batchSyncIcon">⏳</div>
        <div class="batch-sync-text">
          <div class="batch-sync-title" id="batchSyncTitle">Đang gom thao tác cập nhật...</div>
          <div class="batch-sync-sub" id="batchSyncSubtitle">Sẽ đồng bộ lên máy chủ sau 15s</div>
        </div>
        <div class="batch-sync-actions">
          <button type="button" id="batchSyncNowBtn" class="batch-sync-btn" onclick="window.dataStore.flushBatchNow()">Đồng bộ ngay</button>
        </div>
      `;
      document.body.appendChild(banner);
    }
    if (this.hasPendingSync()) {
      this.tickCountdown();
    }
  }

  updateBannerUi({ icon, title, subtitle, btnText = 'Đồng bộ ngay', showBtn = true, pulse = false }) {
    this.initUiElements();
    const banner = document.getElementById('batchSyncBanner');
    if (!banner) return;

    banner.classList.remove('hidden');
    const iconEl = document.getElementById('batchSyncIcon');
    const titleEl = document.getElementById('batchSyncTitle');
    const subEl = document.getElementById('batchSyncSubtitle');
    const btnEl = document.getElementById('batchSyncNowBtn');

    if (iconEl) {
      iconEl.textContent = icon || '⏳';
      if (pulse) iconEl.classList.add('pulse');
      else iconEl.classList.remove('pulse');
    }
    if (titleEl) titleEl.textContent = title;
    if (subEl) subEl.textContent = subtitle;
    if (btnEl) {
      btnEl.textContent = btnText;
      btnEl.style.display = showBtn ? 'inline-block' : 'none';
    }
  }

  hideBanner() {
    if (typeof document === 'undefined') return;
    const banner = document.getElementById('batchSyncBanner');
    if (banner) {
      banner.classList.add('hidden');
    }
  }

  notifyListeners() {
    this.listeners.forEach(fn => {
      try { fn(this); } catch(e) {}
    });
  }

  onSyncChange(fn) {
    if (typeof fn === 'function') this.listeners.push(fn);
  }
}

class DataStore {
  constructor() {
    this.STORAGE_PREFIX = 'revit_hub_';
    // KHÔNG còn token GitHub trong trình duyệt. Mọi đọc/ghi đi qua Cloudflare Worker (API v2),
    // Worker giữ token và kiểm tra quyền theo phiên đăng nhập.
    try { localStorage.removeItem('revit_hub_gh_token'); } catch (e) {}
    this.API_BASE = window.REVIT_HUB_API_BASE || 'https://revit-store-api.revit-store-hub.workers.dev';
    this.GH_PROXY = this.API_BASE + '/api/v2/gh';
    this.GITHUB_CONFIG = {
      owner: 'sonbigcar',
      repo: 'license',
      path: 'revit-store-hub/data/products.json',
      token: 'via-worker' // giữ giá trị khác rỗng để các hàm cũ vẫn chạy; xác thực thật nằm ở authToken()
    };
    this.batchSync = new BatchSyncManager(this);
    this.initDefaultData();
    this.fetchRemoteProducts();
    this.fetchRemoteBankConfig();
    this.fetchRemotePillarsConfig();
    this.fetchRemoteOrders();
    this.fetchRemoteAccounts();
    this.fetchRemoteLicensesVault();
  }

  /** Phiên đăng nhập do Worker cấp (lưu khi đăng nhập trong auth.js) */
  authToken() {
    try { return localStorage.getItem('revit_hub_session_token') || ''; } catch (e) { return ''; }
  }

  isAdminSession() {
    const u = (window.authManager && window.authManager.getCurrentUser()) || null;
    return Boolean(u && u.role === 'admin' && this.authToken());
  }

  async apiPost(path, body) {
    const res = await fetch(this.API_BASE + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(this.authToken() ? { 'Authorization': `Bearer ${this.authToken()}` } : {}) },
      body: JSON.stringify(body || {})
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
  }

  hasPendingSync() {
    return this.batchSync ? this.batchSync.hasPendingSync() : false;
  }

  flushBatchNow() {
    return this.batchSync ? this.batchSync.flushBatchNow() : Promise.resolve();
  }

  queueLicenseBatchDeletion(keysOrIds) {
    return this.batchSync ? this.batchSync.queueLicenseBatchDeletion(keysOrIds) : null;
  }

  queueLicenseUpdate(lic) {
    return this.batchSync ? this.batchSync.queueLicenseUpdate(lic) : null;
  }

  queueAccountDeletion(accId, issueNumber) {
    return this.batchSync ? this.batchSync.queueAccountDeletion(accId, issueNumber) : null;
  }

  queueAccountUpdate(acc) {
    return this.batchSync ? this.batchSync.queueAccountUpdate(acc) : null;
  }

  isLicenseDeleted(keyOrId) {
    return this.batchSync ? this.batchSync.isLicenseDeleted(keyOrId) : false;
  }

  isAccountDeleted(accId, issueNumber) {
    return this.batchSync ? this.batchSync.isAccountDeleted(accId, issueNumber) : false;
  }

  /**
   * GIẢI MÃ NỘI DUNG TỪ GITHUB CONTENTS API AN TOÀN UTF-8
   * Không phụ thuộc vào header Accept: raw (tránh bị trình duyệt chặn CORS)
   */
  decodeGitHubContent(fileData) {
    if (!fileData || !fileData.content) return null;
    try {
      const cleanB64 = fileData.content.replace(/\s/g, '');
      const decodedStr = new TextDecoder('utf-8').decode(Uint8Array.from(atob(cleanB64), c => c.charCodeAt(0)));
      return JSON.parse(decodedStr);
    } catch (e) {
      console.warn('[DecodeGitHubContent] Lỗi giải mã Base64 UTF-8:', e);
      return null;
    }
  }

  /**
   * TỰ ĐỘNG ĐỒNG BỘ CẤU HÌNH TÀI KHOẢN NHẬN TIỀN TỪ MÁY CHỦ TRUNG TÂM
   * Đảm bảo mọi máy tính / điện thoại của khách hàng đều nhận tiền vào đúng 1 STK của Admin
   */
  async fetchRemoteBankConfig() {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    const path = 'revit-store-hub/data/bank_config.json';

    // 1. Ưu tiên cao nhất: Lấy trực tiếp từ GitHub Contents API (0 giây cache, thời gian thực 100%)
    if (token) {
      try {
        const res = await fetch(`${this.GH_PROXY}/contents/${path}?ref=main&t=${Date.now()}`, {
          headers: {
            'Authorization': `Bearer ${this.authToken()}`
          },
          cache: 'no-store'
        });
        if (res.ok) {
          const fileData = await res.json();
          const remoteBankCfg = this.decodeGitHubContent(fileData);
          if (remoteBankCfg && remoteBankCfg.accountNo) {
            this.save('bank_config', remoteBankCfg);
            if (window.adminPanel && window.adminPanel.currentTab === 'settings') {
              window.adminPanel.render();
            }
            return remoteBankCfg;
          }
        }
      } catch (e) {}
    }

    // 2. Dự phòng: raw.githubusercontent.com và file tĩnh data/bank_config.json
    const candidateUrls = [
      `https://raw.githubusercontent.com/${owner}/${repo}/main/${path}?t=${Date.now()}`,
      `data/bank_config.json?t=${Date.now()}`
    ];

    for (const url of candidateUrls) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const remoteBankCfg = await res.json();
          if (remoteBankCfg && remoteBankCfg.accountNo) {
            this.save('bank_config', remoteBankCfg);
            if (window.adminPanel && window.adminPanel.currentTab === 'settings') {
              window.adminPanel.render();
            }
            return remoteBankCfg;
          }
        }
      } catch (err) {
        // Fallback
      }
    }
  }

  /**
   * ĐỒNG BỘ TÀI KHOẢN NGÂN HÀNG LÊN MÁY CHỦ GITHUB TRUNG TÂM
   */
  async syncBankConfigToGitHub(config) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    const path = 'revit-store-hub/data/bank_config.json';
    if (!token) return { success: false, message: 'Chưa cấu hình GitHub Token' };

    try {
      const apiUrl = `${this.GH_PROXY}/contents/${path}`;
      let sha = null;
      try {
        const getRes = await fetch(apiUrl + `?ref=main&t=${Date.now()}`, {
          headers: {
            'Authorization': `Bearer ${this.authToken()}`
          }
        });
        if (getRes.ok) {
          const fileData = await getRes.json();
          sha = fileData.sha;
        }
      } catch (e) {}

      const jsonStr = JSON.stringify(config, null, 2);
      const utf8Bytes = new TextEncoder().encode(jsonStr);
      let binary = '';
      for (let i = 0; i < utf8Bytes.length; i++) {
        binary += String.fromCharCode(utf8Bytes[i]);
      }
      const base64Content = btoa(binary);

      const putBody = {
        message: `Admin update receiving bank account: ${config.accountNo} - ${config.bankName}`,
        content: base64Content,
        branch: 'main'
      };
      if (sha) putBody.sha = sha;

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${this.authToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(putBody)
      });

      if (putRes.ok) {
        return { success: true };
      } else {
        const errJson = await putRes.json();
        return { success: false, message: errJson.message || 'Lỗi HTTP ' + putRes.status };
      }
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  /**
   * TỰ ĐỘNG ĐỒNG BỘ DỮ LIỆU TỪ MÁY CHỦ TRUNG TÂM CHO MỌI MÁY TÍNH
   * Khi bất kỳ người dùng/khách nào vào web trên máy tính khác, hệ thống sẽ tự động
   * lấy file data/products.json mới nhất từ repo/server và hiển thị ngay lập tức.
   */
  async fetchRemoteProducts() {
    const { owner, repo, path, token } = this.GITHUB_CONFIG;

    // 1. Ưu tiên cao nhất: GitHub Contents API với Token (0 giây delay, CORS chuẩn, real-time từ Git HEAD)
    if (token) {
      try {
        const res = await fetch(`${this.GH_PROXY}/contents/${path}?ref=main&t=${Date.now()}`, {
          headers: {
            'Authorization': `Bearer ${this.authToken()}`
          },
          cache: 'no-store'
        });
        if (res.ok) {
          const fileData = await res.json();
          const remoteProducts = this.decodeGitHubContent(fileData);
          if (Array.isArray(remoteProducts) && remoteProducts.length > 0) {
            this.save('products', remoteProducts);
            if (window.storeApp && typeof window.storeApp.renderProducts === 'function') {
              window.storeApp.renderProducts();
            }
            if (window.adminPanel && document.getElementById('adminView') && !document.getElementById('adminView').classList.contains('hidden')) {
              window.adminPanel.render();
            }
            return remoteProducts;
          }
        }
      } catch (e) {
        console.warn('[Fetch Products] API Contents fallback:', e.message);
      }
    }

    // 2. Dự phòng: raw.githubusercontent.com
    try {
      const rawUrl = `https://raw.githubusercontent.com/${owner}/${repo}/main/${path}?t=${Date.now()}`;
      const res = await fetch(rawUrl, { cache: 'no-store' });
      if (res.ok) {
        const remoteProducts = await res.json();
        if (Array.isArray(remoteProducts) && remoteProducts.length > 0) {
          this.save('products', remoteProducts);
          if (window.storeApp && typeof window.storeApp.renderProducts === 'function') {
            window.storeApp.renderProducts();
          }
          if (window.adminPanel && document.getElementById('adminView') && !document.getElementById('adminView').classList.contains('hidden')) {
            window.adminPanel.render();
          }
          return remoteProducts;
        }
      }
    } catch (err) {
      console.warn('[Fetch Products] Raw GitHub fallback:', err.message);
    }

    // 3. Dự phòng cuối: file tĩnh local data/products.json
    try {
      const res = await fetch(`data/products.json?t=${Date.now()}`, { cache: 'no-store' });
      if (res.ok) {
        const remoteProducts = await res.json();
        if (Array.isArray(remoteProducts) && remoteProducts.length > 0) {
          this.save('products', remoteProducts);
          if (window.storeApp && typeof window.storeApp.renderProducts === 'function') {
            window.storeApp.renderProducts();
          }
          return remoteProducts;
        }
      }
    } catch (err) {}
  }

  /**
   * ĐỒNG BỘ DANH MỤC LÊN MÁY CHỦ GITHUB TRUNG TÂM KHI ADMIN ĐĂNG HOẶC SỬA SẢN PHẨM
   * Giúp mọi máy tính người dùng truy cập web đều thấy ngay sản phẩm vừa đăng
   */
  async syncProductsToGitHub(products) {
    const { owner, repo, path, token } = this.GITHUB_CONFIG;
    if (!token) return { success: false, message: 'Chưa cấu hình GitHub Token' };

    try {
      const apiUrl = `${this.GH_PROXY}/contents/${path}`;

      // 1. Lấy SHA của file hiện tại trên GitHub
      let sha = null;
      try {
        const getRes = await fetch(apiUrl + `?ref=main&t=${Date.now()}`, {
          headers: {
            'Authorization': `Bearer ${this.authToken()}`
          }
        });
        if (getRes.ok) {
          const fileData = await getRes.json();
          sha = fileData.sha;
        }
      } catch (e) {}

      // 2. Chuyển JSON thành Base64 UTF-8 an toàn
      const jsonStr = JSON.stringify(products, null, 2);
      const utf8Bytes = new TextEncoder().encode(jsonStr);
      let binary = '';
      for (let i = 0; i < utf8Bytes.length; i++) {
        binary += String.fromCharCode(utf8Bytes[i]);
      }
      const base64Content = btoa(binary);

      // 3. Commit trực tiếp lên nhánh main (không dùng [skip ci] để GitHub Pages tự động build)
      const putBody = {
        message: `Admin update catalog: ${products.length} products`,
        content: base64Content,
        branch: 'main'
      };
      if (sha) putBody.sha = sha;

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${this.authToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(putBody)
      });

      if (putRes.ok) {
        return { success: true };
      } else {
        const errJson = await putRes.json();
        return { success: false, message: errJson.message || 'Lỗi HTTP ' + putRes.status };
      }
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  initDefaultData() {
    // 1. DỮ LIỆU SẢN PHẨM: TOOLS, FAMILY & TEMPLATE (CÓ VIDEO REVIEW)
    const defaultProducts = [
      // --- NHÓM 1: REVIT TOOLS (ADD-IN) ---
      {
        id: 'tool-001',
        name: 'MEP Auto Routing & Smart Elevation Pro',
        slug: 'mep-auto-routing-smart-elevation-pro',
        product_type: 'tool',
        category: 'Revit Add-in Tự Động Hóa',
        description: 'Công cụ số 1 cho kỹ sư MEP: Tự động vẽ đường ống né dầm né cột chỉ với 1 cú click. Tự động kiểm tra xung đột thời gian thực và xuất báo cáo va chạm chi tiết sang Excel.',
        short_description: 'Tự động né dầm/cột cho ống gió & ống nước, giải quyết va chạm tức thì.',
        revit_versions: ['2022', '2023', '2024', '2025'],
        thumbnail_url: 'assets/card_tools.jpg',
        video_url: 'https://www.youtube.com/embed/5qap5aO4i9A', // Video demo MEP automation
        price: 1800000,
        sale_price: 1200000,
        billing_cycle: 'yearly',
        is_active: true,
        metadata: {
          version: 'v2.4.0',
          target_revit: 'Revit 2022-2025',
          file_name: 'MEP_Routing_Pro_v2.4.0_Setup.exe',
          file_size: '28.5 MB',
          author: 'RevitHub Studio'
        }
      },
      {
        id: 'tool-002',
        name: 'Batch Sheet Exporter & Auto Renaming Pro',
        slug: 'batch-sheet-exporter-auto-renaming',
        product_type: 'tool',
        category: 'Revit Add-in Tự Động Hóa',
        description: 'Công cụ xuất hàng loạt bản vẽ PDF, DWG, NWC theo cú pháp chuẩn ISO 19650. Tự động đánh số và sắp xếp bản vẽ theo tiến độ dự án, tiết kiệm 90% thời gian.',
        short_description: 'Xuất hàng loạt PDF/DWG/NWC chuẩn ISO 19650, tiết kiệm 90% thời gian.',
        revit_versions: ['2021', '2022', '2023', '2024', '2025'],
        thumbnail_url: 'https://images.unsplash.com/photo-1551288049-bebda4e38f71?auto=format&fit=crop&w=800&q=80',
        video_url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
        price: 950000,
        sale_price: 750000,
        billing_cycle: 'yearly',
        is_active: true,
        metadata: {
          version: 'v1.8.2',
          target_revit: 'Revit 2021-2025',
          file_name: 'Batch_Sheet_Exporter_Setup.zip',
          file_size: '15.2 MB',
          author: 'RevitHub Studio'
        }
      },
      {
        id: 'tool-003',
        name: 'Rebar Detailer & Auto Scheduling Pro',
        slug: 'rebar-detailer-auto-scheduling',
        product_type: 'tool',
        category: 'Revit Add-in Kết Cấu',
        description: 'Tự động rải thép dầm, cột, móng, sàn theo TCVN 5574:2018. Tự động gắn tag thép hình học, sinh bảng thống kê thép chuẩn xác 100% không cần Dynamo.',
        short_description: 'Tự động rải thép dầm/cột và sinh bảng thống kê thép chuẩn TCVN.',
        revit_versions: ['2022', '2023', '2024', '2025'],
        thumbnail_url: 'https://images.unsplash.com/photo-1504384308090-c894fdcc538d?auto=format&fit=crop&w=800&q=80',
        video_url: 'https://www.youtube.com/embed/kJQP7kiw5Fk',
        price: 1500000,
        sale_price: 1100000,
        billing_cycle: 'yearly',
        is_active: true,
        metadata: {
          version: 'v3.1.0',
          target_revit: 'Revit 2022-2025',
          file_name: 'Rebar_Detailer_Setup.exe',
          file_size: '22.0 MB',
          author: 'RevitHub Studio'
        }
      },

      // --- NHÓM 2: REVIT FAMILY (.RFA) ---
      {
        id: 'fam-001',
        name: 'Bơm Chữa Cháy Trục Đứng Đa Tầng Cánh (Multistage Fire Pump)',
        slug: 'bom-chua-chay-truc-dung-da-tang-canh',
        product_type: 'family',
        category: 'MEP - Phòng Cháy Chữa Cháy',
        description: 'Family Revit chuẩn MEP đầy đủ connector PCCC (Suction/Discharge) và Cấp điện. Tham số đầy đủ theo Catalogue Grundfos/Ebara, tích hợp 2D Symbol TCVN hiển thị sắc nét trên mặt bằng mà không làm nặng mô hình.',
        short_description: 'Family chuẩn MEP đầy đủ Connector nước & điện, chuẩn TCVN.',
        revit_versions: ['2021', '2022', '2023', '2024', '2025'],
        thumbnail_url: 'assets/card_family.jpg',
        video_url: 'https://www.youtube.com/embed/5qap5aO4i9A',
        price: 350000,
        sale_price: 250000,
        billing_cycle: 'one_time',
        is_active: true,
        metadata: {
          lod: 'LOD 350',
          category: 'Mechanical Equipment',
          file_name: 'AHC_Vertical_FirePump_v2024.rfa',
          file_size: '4.8 MB',
          omniclass: '23.35.10.11'
        }
      },
      {
        id: 'fam-002',
        name: 'Van Bướm Tín Hiệu Điện Kèm Công Tắc Giám Sát',
        slug: 'van-buom-tin-hieu-dien-kem-cong-tac',
        product_type: 'family',
        category: 'MEP - Cấp Thoát Nước & PCCC',
        description: 'Van bướm kèm công tắc báo trạng thái Đóng/Mở về tủ trung tâm PCCC. Dải kích thước từ DN50 đến DN300, đầy đủ thông số thủy lực, áp lực làm việc PN16/PN25.',
        short_description: 'Đầy đủ dải kích thước DN50-DN300, tích hợp thông số thủy lực.',
        revit_versions: ['2022', '2023', '2024', '2025'],
        thumbnail_url: 'https://images.unsplash.com/photo-1581092335397-9583fe92d232?auto=format&fit=crop&w=800&q=80',
        video_url: 'https://www.youtube.com/embed/kJQP7kiw5Fk',
        price: 200000,
        sale_price: 150000,
        billing_cycle: 'one_time',
        is_active: true,
        metadata: {
          lod: 'LOD 300',
          category: 'Pipe Accessories',
          file_name: 'Signal_Butterfly_Valve_DN50-300.rfa',
          file_size: '3.2 MB'
        }
      },
      {
        id: 'fam-003',
        name: 'Cửa Đi Nhôm Kính Xingfa Hệ 55 Mở Quay 1-2 Cánh Parametric',
        slug: 'cua-di-nhom-kinh-xingfa-he-55',
        product_type: 'family',
        category: 'Kiến Trúc - Cửa & Vách',
        description: 'Family cửa nhôm Xingfa hệ 55 đầy đủ thông số biến thiên (Parametric: Chiều rộng, chiều cao, độ dày kính, màu nhôm). Tích hợp góc mở 2D/3D linh hoạt.',
        short_description: 'Family thông số biến thiên linh hoạt, đầy đủ thông số kích thước cửa.',
        revit_versions: ['2020', '2021', '2022', '2023', '2024', '2025'],
        thumbnail_url: 'https://images.unsplash.com/photo-1534237710431-e2fc698436d0?auto=format&fit=crop&w=800&q=80',
        video_url: 'https://www.youtube.com/embed/dQw4w9WgXcQ',
        price: 180000,
        sale_price: 120000,
        billing_cycle: 'one_time',
        is_active: true,
        metadata: {
          lod: 'LOD 300',
          category: 'Doors',
          file_name: 'Xingfa_Door_System55_Parametric.rfa',
          file_size: '3.6 MB'
        }
      },

      // --- NHÓM 3: PROJECT TEMPLATES (.RTE) ---
      {
        id: 'tmpl-001',
        name: 'Template Revit MEP Nhà Cao Tầng & TTTM Chuẩn TCVN / ISO 19650',
        slug: 'template-revit-mep-nha-cao-tang-tcvn',
        product_type: 'template',
        category: 'Project Template - MEP',
        description: 'Bộ Template dự án MEP hoàn chỉnh nhất: Cấu hình sẵn toàn bộ Pipe System, Duct System, View Template phân hệ (HVAC, PCCC, Cấp thoát nước, Điện), Bộ lọc màu Filter tiêu chuẩn, Khung tên Titleblock chuẩn quốc tế.',
        short_description: 'Template đầy đủ View Template, hệ thống đường ống và bảng thống kê MEP.',
        revit_versions: ['2022', '2023', '2024', '2025'],
        thumbnail_url: 'https://images.unsplash.com/photo-1503387762-592deb58ef4e?auto=format&fit=crop&w=800&q=80',
        video_url: 'https://www.youtube.com/embed/5qap5aO4i9A',
        price: 850000,
        sale_price: 590000,
        billing_cycle: 'one_time',
        is_active: true,
        metadata: {
          format: '.RTE (Revit Template)',
          file_name: 'RevitHub_MEP_HighRise_Template_v2024.rte',
          file_size: '45.0 MB',
          standards: 'TCVN, NFPA, ISO 19650'
        }
      },
      {
        id: 'tmpl-002',
        name: 'Template Kiến Trúc Nhà Phố & Biệt Thự Hiện Đại TCVN',
        slug: 'template-kien-truc-nha-pho-biet-thu',
        product_type: 'template',
        category: 'Project Template - Kiến Trúc',
        description: 'Template thiết kế nhà phố, biệt thự: Cài đặt sẵn thư viện tường nhiều lớp, chủng loại trần, sàn, ghi chú ký hiệu dim/tag chuẩn bản vẽ thi công Việt Nam, tự động xuất diện tích phòng và bảng vật liệu.',
        short_description: 'Bộ template chuyên nghiệp cho kiến trúc sư, xuất hồ sơ thi công nhanh chóng.',
        revit_versions: ['2021', '2022', '2023', '2024', '2025'],
        thumbnail_url: 'https://images.unsplash.com/photo-1600585154340-be6161a56a0c?auto=format&fit=crop&w=800&q=80',
        video_url: 'https://www.youtube.com/embed/kJQP7kiw5Fk',
        price: 650000,
        sale_price: 450000,
        billing_cycle: 'one_time',
        is_active: true,
        metadata: {
          format: '.RTE (Revit Template)',
          file_name: 'RevitHub_Architectural_Villa_Template.rte',
          file_size: '38.0 MB',
          standards: 'TCVN Hồ sơ thiết kế kỹ thuật'
        }
      }
    ];

    // Đảm bảo có dữ liệu ban đầu nếu localStorage hoàn toàn trống
    const existing = this.get('products');
    if (!existing || !Array.isArray(existing) || existing.length === 0) {
      this.save('products', defaultProducts);
    }

    // 2. DỮ LIỆU TÀI KHOẢN NGƯỜI DÙNG: Chỉ lưu 1 tài khoản Admin chính chủ duy nhất (sonbigcar)
    const defaultAccounts = [
      {
        id: 'acc-admin-01',
        email: 'admin@doanson.com',
        username: 'sonbigcar',
        full_name: 'Đoàn Thanh Sơn (Admin)',
        phone: '0908123456',
        company: 'DoanSon BIM Studio',
        role: 'admin',
        status: 'active',
        created_at: '2026-01-01T00:00:00Z',
        orders_count: 0
      }
    ];

    if (!localStorage.getItem(this.STORAGE_PREFIX + 'accounts')) {
      this.save('accounts', defaultAccounts);
    } else {
      // Tự động dọn dẹp các tài khoản ảo mẫu nếu còn lưu trong trình duyệt
      this.cleanupDummyAccounts();
    }

    // 3. DỮ LIỆU ĐẶT HÀNG DỊCH VỤ THUÊ VIẾT TOOLS & TẠO TEMPLATE
    if (!localStorage.getItem(this.STORAGE_PREFIX + 'custom_requests')) {
      const defaultRequests = [
        {
          id: 'req-001',
          customer_name: 'Công ty Cổ phần Tư vấn Thiết kế BIM Group',
          contact_email: 'bim.director@bimgroup.vn',
          phone: '0903888777',
          service_type: 'Viết Add-in Revit Riêng',
          title: 'Add-in tự động tính toán thủy lực và chọn đường kính ống nước lạnh Chiller',
          description: 'Cần viết plugin Revit C# kết nối cơ sở dữ liệu tổn thất áp lực để tự động gắn thông số vào đường ống và xuất bảng tính sang Excel theo biểu mẫu nội bộ.',
          status: 'in_progress',
          created_at: '2026-03-15T10:00:00Z'
        },
        {
          id: 'req-002',
          customer_name: 'S-Design Architecture Studio',
          contact_email: 'contact@sdesign.vn',
          phone: '0912888999',
          service_type: 'Xây dựng Bộ Template Chuẩn',
          title: 'Chuẩn hóa bộ Template Kiến trúc & Quy hoạch cho 50 máy trạm',
          description: 'Xây dựng Shared Parameter, View Template đồng bộ và chuyển đổi toàn bộ thư viện AutoCAD sang Family Revit chuẩn.',
          status: 'new',
          created_at: '2026-03-18T16:45:00Z'
        }
      ];
      this.save('custom_requests', defaultRequests);
    }

    if (!localStorage.getItem(this.STORAGE_PREFIX + 'orders')) {
      this.save('orders', []);
    }
    if (!localStorage.getItem(this.STORAGE_PREFIX + 'user_purchases')) {
      this.save('user_purchases', []);
    }
    if (!localStorage.getItem(this.STORAGE_PREFIX + 'licenses')) {
      this.save('licenses', []);
    }
    if (!localStorage.getItem(this.STORAGE_PREFIX + 'download_logs')) {
      this.save('download_logs', []);
    }
  }

  get(key) {
    try {
      return JSON.parse(localStorage.getItem(this.STORAGE_PREFIX + key)) || [];
    } catch (e) {
      return [];
    }
  }

  save(key, data) {
    localStorage.setItem(this.STORAGE_PREFIX + key, JSON.stringify(data));
  }

  getProducts() {
    return this.get('products');
  }

  getProductById(id) {
    return this.getProducts().find(p => p.id === id);
  }

  /**
   * ADMIN THÊM / CẬP NHẬT SẢN PHẨM & NIÊM YẾT GIÁ
   */
  async saveProduct(product) {
    const products = this.getProducts();
    const idx = products.findIndex(p => p.id === product.id);
    if (idx >= 0) {
      products[idx] = product;
    } else {
      products.unshift(product);
    }
    this.save('products', products);

    // Tự động đẩy lên máy chủ trung tâm để mọi người dùng đều thấy
    return await this.syncProductsToGitHub(products);
  }

  async deleteProduct(productId) {
    let products = this.getProducts();
    products = products.filter(p => p.id !== productId);
    this.save('products', products);

    // Tự động đồng bộ xóa trên máy chủ trung tâm
    return await this.syncProductsToGitHub(products);
  }

  getAccounts() {
    return this.get('accounts');
  }

  /**
   * TẢI TOÀN BỘ TÀI KHOẢN TỪ MÁY CHỦ GITHUB ISSUES VỀ
   * Đảm bảo tài khoản người dùng đăng ký không bao giờ bị mất hoặc reset sau vài ngày
   */
  async fetchRemoteAccounts() {
    if (this.batchSync && this.batchSync.hasPendingSync()) {
      return this.getAccounts();
    }
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token) return this.getAccounts();

    try {
      const res = await fetch(`${this.GH_PROXY}/issues?state=all&per_page=100&t=${Date.now()}`, {
        headers: {
          'Authorization': `Bearer ${this.authToken()}`
        }
      });

      if (res.ok) {
        const issues = await res.json();
        const currentAccounts = this.getAccounts() || [];
        const adminAccount = currentAccounts.find(a => a.id === 'acc-admin-01' || a.username === 'sonbigcar') || {
          id: 'acc-admin-01',
          email: 'admin@doanson.com',
          username: 'sonbigcar',
          full_name: 'Đoàn Thanh Sơn (Admin)',
          phone: '0908123456',
          company: 'DoanSon BIM Studio',
          role: 'admin',
          status: 'active',
          created_at: '2026-01-01T00:00:00Z',
          orders_count: 0
        };

        const remoteAccountsMap = new Map();

        for (const issue of issues) {
          if (issue.title && issue.title.startsWith('[ACCOUNT]') && issue.body) {
            // Nếu issue đã bị đánh dấu xóa hoặc đang trong danh sách chờ xóa thì bỏ qua
            if (issue.state === 'closed' && (issue.title.includes('[DELETED]') || issue.state_reason === 'not_planned')) {
              continue;
            }
            if (this.batchSync && this.batchSync.isAccountDeleted(null, issue.number)) {
              continue;
            }
            const match = issue.body.match(/<!-- ACCOUNT_DATA_JSON_START -->(.*?)<!-- ACCOUNT_DATA_JSON_END -->/s);
            if (match) {
              try {
                const accData = JSON.parse(match[1]);
                accData.github_issue_number = issue.number;
                if (this.batchSync && this.batchSync.isAccountDeleted(accData.id, issue.number)) {
                  continue;
                }
                if (accData.id === 'acc-admin-01' || (accData.username && accData.username.toLowerCase() === 'sonbigcar')) {
                  Object.assign(adminAccount, accData);
                } else {
                  const key = accData.id || accData.email;
                  remoteAccountsMap.set(key, accData);
                }
              } catch (e) {}
            }
          }
        }

        // BƯỚC QUAN TRỌNG: Máy B CHỈ GIỮ Admin và các tài khoản đang ACTIVE trên Server
        // Bất kỳ tài khoản nào đã bị xóa ở Máy A sẽ tự động biến mất trên Máy B
        // SMART MERGE: Hợp nhất an toàn, không bao giờ xóa mù quáng tài khoản local
        const mergedAccountsMap = new Map();
        mergedAccountsMap.set(adminAccount.id, adminAccount);

        // 1. Nạp toàn bộ tài khoản từ remote server
        remoteAccountsMap.forEach((acc) => {
          const key = acc.id || acc.email;
          mergedAccountsMap.set(key, acc);
        });

        // 2. Bảo toàn tất cả tài khoản local chưa bị xóa (mới đăng ký hoặc remote chưa kịp sync)
        const currentUser = (window.authManager && typeof window.authManager.getCurrentUser === 'function') ? window.authManager.getCurrentUser() : null;

        currentAccounts.forEach(locAcc => {
          if (!locAcc) return;
          const locKey = locAcc.id || locAcc.email;
          if (locAcc.id === 'acc-admin-01' || (locAcc.username && locAcc.username.toLowerCase() === 'sonbigcar')) return;

          // Nếu tài khoản đã bị chủ động xóa qua tombstone thì bỏ qua
          if (this.batchSync && this.batchSync.isAccountDeleted(locAcc.id, locAcc.github_issue_number)) {
            return;
          }

          if (mergedAccountsMap.has(locKey)) {
            // Đã có từ remote, gộp thông tin an toàn
            const remoteAcc = mergedAccountsMap.get(locKey);
            mergedAccountsMap.set(locKey, { ...locAcc, ...remoteAcc });
          } else {
            // Chưa có trên remote: Đây là tài khoản local hợp lệ mới tạo hoặc remote đang delay!
            // TUYỆT ĐỐI GIỮ LẠI, ngăn chặn mất tài khoản!
            mergedAccountsMap.set(locKey, locAcc);
            // Đưa vào hàng đợi sync nếu chưa có trên GitHub
            if (!locAcc.github_issue_number && this.batchSync) {
              this.batchSync.queueAccountUpdate(locAcc);
            }
          }
        });

        // 3. Đảm bảo currentUser luôn tồn tại trong danh sách accounts
        if (currentUser && currentUser.id && currentUser.id !== 'acc-admin-01') {
          const userKey = currentUser.id || currentUser.email;
          if (!mergedAccountsMap.has(userKey)) {
            mergedAccountsMap.set(userKey, currentUser);
          }
        }

        const consolidatedAccounts = Array.from(mergedAccountsMap.values());
        this.save('accounts', consolidatedAccounts);
        if (window.adminPanel && window.adminPanel.currentTab === 'accounts') {
          window.adminPanel.render();
        }
        return consolidatedAccounts;
      }
    } catch (err) {
      console.warn('[Sync Accounts] Lỗi tải tài khoản từ GitHub:', err.message);
    }
    return this.getAccounts();
  }

  /**
   * ĐỒNG BỘ TÀI KHOẢN LÊN GITHUB ISSUES ĐỂ LƯU TRỮ VĨNH VIỄN TRÊN ĐÁM MÂY
   */
  async syncAccountToGitHub(account) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token || !account || !account.email) return { success: false };

    try {
      const title = `[ACCOUNT] ${account.username || account.email} (${account.email}) [${account.role || 'customer'}]`;
      const body = [
        `### 👤 Hồ Sơ Tài Khoản: ${account.full_name || account.username}`,
        `- **Tên đăng nhập:** \`${account.username}\``,
        `- **Email:** ${account.email}`,
        `- **Họ và tên:** ${account.full_name || 'Chưa cung cấp'}`,
        `- **Số điện thoại:** ${account.phone || 'Chưa cung cấp'}`,
        `- **Công ty / Đơn vị:** ${account.company || 'Cá nhân'}`,
        `- **Phân quyền:** \`${account.role || 'customer'}\``,
        `- **Trạng thái:** \`${account.status || 'active'}\``,
        `- **Ngày tạo:** ${account.created_at || new Date().toISOString()}`,
        `\n<!-- ACCOUNT_DATA_JSON_START -->${JSON.stringify(account)}<!-- ACCOUNT_DATA_JSON_END -->`
      ].join('\n');

      if (account.github_issue_number) {
        const patchRes = await fetch(`${this.GH_PROXY}/issues/${account.github_issue_number}`, {
          method: 'PATCH',
          headers: {
            'Authorization': `Bearer ${this.authToken()}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            title,
            body,
            state: account.status === 'suspended' ? 'closed' : 'open'
          })
        });
        if (patchRes.ok) return { success: true };
      } else {
        const postRes = await fetch(`${this.GH_PROXY}/issues`, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${this.authToken()}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ title, body })
        });
        if (postRes.ok) {
          const issueData = await postRes.json();
          account.github_issue_number = issueData.number;
          const accounts = this.getAccounts();
          const idx = accounts.findIndex(a => a.id === account.id || a.email === account.email);
          if (idx >= 0) {
            accounts[idx].github_issue_number = issueData.number;
            this.save('accounts', accounts);
          }
          return { success: true, issue_number: issueData.number };
        }
        const errData = await postRes.json().catch(() => ({}));
        return { success: false, status: postRes.status, message: errData.message || errData.error };
      }
    } catch (e) {
      console.warn('[Sync Account] Lỗi lưu tài khoản lên cloud:', e.message);
    }
    return { success: false };
  }

  async deleteAccountIssue(issueNumber) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token || !issueNumber) return false;
    try {
      const res = await fetch(`${this.GH_PROXY}/issues/${issueNumber}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${this.authToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          title: `[ACCOUNT DELETED] #${issueNumber}`,
          state: 'closed',
          state_reason: 'not_planned'
        })
      });
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  async saveAccount(account) {
    const accounts = this.getAccounts();
    const idx = accounts.findIndex(a => a.id === account.id || a.email === account.email);
    if (idx >= 0) {
      accounts[idx] = { ...accounts[idx], ...account };
    } else {
      accounts.unshift(account);
    }
    this.save('accounts', accounts);
    if (this.batchSync) {
      this.batchSync.queueAccountUpdate(account);
      return { success: true, queued: true };
    }
    return await this.syncAccountToGitHub(account);
  }

  async deleteAccount(accountId) {
    let accounts = this.getAccounts();
    const target = accounts.find(a => a.id === accountId);
    accounts = accounts.filter(a => a.id !== accountId);
    this.save('accounts', accounts);

    if (this.batchSync) {
      this.batchSync.queueAccountDeletion(accountId, target ? target.github_issue_number : null);
    } else if (target && target.github_issue_number) {
      await this.deleteAccountIssue(target.github_issue_number);
    }
  }

  getCustomRequests() {
    return this.get('custom_requests');
  }

  async saveCustomRequest(req) {
    const requests = this.getCustomRequests();
    requests.unshift(req);
    this.save('custom_requests', requests);
    await this.syncCustomRequestToGitHub(req);
  }

  deleteCustomRequest(reqId) {
    let requests = this.getCustomRequests();
    requests = requests.filter(r => r.id !== reqId);
    this.save('custom_requests', requests);
  }

  async syncCustomRequestToGitHub(req) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token) return;
    try {
      const title = `[CUSTOM REQUEST] ${req.customer_name} - ${req.service_type}`;
      const body = `### ✍️ Yêu Cầu Thuê Lập Trình & Thiết Kế Mới\n- **Khách hàng:** ${req.customer_name}\n- **Email:** ${req.contact_email}\n- **SĐT:** ${req.phone || 'Chưa cung cấp'}\n- **Loại dịch vụ:** ${req.service_type}\n- **Tiêu đề:** ${req.title}\n- **Mô tả chi tiết:**\n${req.description}\n\n<!-- REQUEST_DATA_JSON_START -->${JSON.stringify(req)}<!-- REQUEST_DATA_JSON_END -->`;
      await fetch(`${this.GH_PROXY}/issues`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.authToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ title, body })
      });
    } catch (e) {}
  }

  getOrders() {
    return this.get('orders');
  }

  /**
   * LƯU ĐƠN HÀNG VÀ TỰ ĐỘNG ĐỒNG BỘ LÊN MÁY CHỦ GITHUB (THỜI GIAN THỰC)
   * Giúp Admin trên máy tính/điện thoại khác ngay lập tức thấy đơn khách vừa đặt
   */
  async saveOrder(order) {
    const orders = this.getOrders();
    const index = orders.findIndex(o => o.id === order.id || o.order_code === order.order_code);
    if (index >= 0) {
      orders[index] = { ...orders[index], ...order };
    } else {
      orders.unshift(order);
    }
    this.save('orders', orders);

    // Đồng bộ lên máy chủ trung tâm
    return await this.syncOrderToGitHub(order);
  }

  /**
   * ĐỒNG BỘ ĐƠN HÀNG LÊN MÁY CHỦ GITHUB ISSUES
   */
  async syncOrderToGitHub(order) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token) return { success: false, message: 'Chưa có token' };

    // Hàng đợi tuần tự hóa để tránh trùng lặp request khi khách thao tác nhanh
    this._orderSyncPromises = this._orderSyncPromises || {};
    if (this._orderSyncPromises[order.order_code]) {
      try {
        await this._orderSyncPromises[order.order_code];
      } catch (e) {}
    }

    const doSync = async () => {
      try {
        // Tìm lại issue_number từ cache nếu đơn hàng chưa có
        if (!order.github_issue_number) {
          const cachedOrders = this.get('orders') || [];
          const matched = cachedOrders.find(o => o.order_code === order.order_code && o.github_issue_number);
          if (matched) {
            order.github_issue_number = matched.github_issue_number;
          }
        }

        const itemsList = (order.items || []).map(i => `- ${i.name} (${(i.price || 0).toLocaleString('vi-VN')} ₫)`).join('\n');
        const markdownBody = [
          `### 📦 Đơn Hàng #${order.order_code}`,
          `- **Khách hàng:** ${order.user_name || 'Khách'} (${order.user_email || 'Chưa có email'})`,
          `- **Tổng tiền:** ${(order.total_amount || 0).toLocaleString('vi-VN')} ₫`,
          `- **Cú pháp chuyển khoản:** ${order.transfer_content || 'DOANSON ' + order.order_code}`,
          `- **Trạng thái:** \`${order.status}\``,
          `- **Thời gian đặt:** ${order.created_at}`,
          order.notified_at ? `- **Khách báo đã chuyển khoản lúc:** ${order.notified_at}` : '',
          order.paid_at ? `- **Thời gian Admin duyệt:** ${order.paid_at}` : '',
          `\n#### Danh sách sản phẩm mua:\n${itemsList}`,
          `\n<!-- ORDER_DATA_JSON_START -->${JSON.stringify(order)}<!-- ORDER_DATA_JSON_END -->`
        ].filter(Boolean).join('\n');

        const title = `[ORDER #${order.order_code}] ${order.user_name || 'Khách'} - ${(order.total_amount || 0).toLocaleString('vi-VN')}đ (${order.status})`;

        if (order.github_issue_number) {
          // Cập nhật đơn hàng đã có trên GitHub
          const patchRes = await fetch(`${this.GH_PROXY}/issues/${order.github_issue_number}`, {
            method: 'PATCH',
            headers: {
              'Authorization': `Bearer ${this.authToken()}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              title,
              body: markdownBody,
              state: order.status === 'paid' ? 'closed' : 'open'
            })
          });
          if (patchRes.ok) return { success: true, issue_number: order.github_issue_number };
        } else {
          // Tạo mới đơn hàng trên GitHub
          const postRes = await fetch(`${this.GH_PROXY}/issues`, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${this.authToken()}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({
              title,
              body: markdownBody
            })
          });

          if (postRes.ok) {
            const issueData = await postRes.json();
            order.github_issue_number = issueData.number;
            // Lưu lại issue number vào cache local
            const orders = this.getOrders();
            const idx = orders.findIndex(o => o.order_code === order.order_code);
            if (idx >= 0) {
              orders[idx].github_issue_number = issueData.number;
              this.save('orders', orders);
            }
            return { success: true, issue_number: issueData.number };
          }
        }
      } catch (err) {
        console.warn('[Sync Order] Lỗi đồng bộ đơn hàng:', err.message);
      }
      return { success: false };
    };

    const currentPromise = doSync();
    this._orderSyncPromises[order.order_code] = currentPromise;
    return await currentPromise;
  }

  /**
   * ĐÓNG HOẶC HỦY ISSUE ĐƠN HÀNG TRÊN GITHUB KHI ADMIN XÓA ĐƠN
   */
  async deleteOrderIssue(issueNumber) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token || !issueNumber) return false;
    try {
      const res = await fetch(`${this.GH_PROXY}/issues/${issueNumber}`, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${this.authToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          title: `[ORDER DELETED] #${issueNumber}`,
          state: 'closed',
          state_reason: 'not_planned'
        })
      });
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  /**
   * TẢI TOÀN BỘ ĐƠN HÀNG TỪ MÁY CHỦ GITHUB VỀ (CHO CẢ MÁY ADMIN VÀ KHÁCH)
   * Đảm bảo đồng bộ chuẩn xác giữa Máy A và Máy B, loại bỏ đơn đã xóa
   */
  async fetchRemoteOrders() {
    if (this.batchSync && this.batchSync.hasPendingSync()) {
      return this.getOrders();
    }
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token) return this.getOrders();

    try {
      const res = await fetch(`${this.GH_PROXY}/issues?state=all&per_page=100&t=${Date.now()}`, {
        headers: {
          'Authorization': `Bearer ${this.authToken()}`
        }
      });

      if (res.ok) {
        const issues = await res.json();
        const remoteOrdersMap = new Map();

        for (const issue of issues) {
          // Bỏ qua các issue đã bị xóa hoặc không phải đơn hàng
          if (issue.title && (issue.title.includes('[ORDER DELETED]') || issue.title.includes('[DELETED]'))) {
            continue;
          }
          if (issue.title && issue.title.startsWith('[ORDER #') && issue.body) {
            const match = issue.body.match(/<!-- ORDER_DATA_JSON_START -->(.*?)<!-- ORDER_DATA_JSON_END -->/s);
            if (match) {
              try {
                const orderData = JSON.parse(match[1]);
                orderData.github_issue_number = issue.number;
                if (issue.state === 'closed' && orderData.status !== 'cancelled') {
                  orderData.status = 'paid';
                }
                const oKey = orderData.order_code || ('issue-' + issue.number);
                remoteOrdersMap.set(oKey, orderData);
              } catch (e) {}
            }
          }
        }

        // ĐỒNG BỘ TOÀN DIỆN MÁY B VỚI MÁY A:
        // Lấy danh sách active orders từ server (loại bỏ sạch các đơn đã xóa ở máy A)
        // SMART MERGE CHO ĐƠN HÀNG: Giữ lại các đơn hàng local pending/mới chưa kịp tạo issue
        const currentOrders = this.getOrders() || [];
        const mergedOrdersMap = new Map();

        // 1. Nạp đơn hàng từ remote
        remoteOrdersMap.forEach((ord, key) => {
          mergedOrdersMap.set(String(key), ord);
        });

        // 2. Giữ lại đơn hàng local chưa có trên remote (ví dụ mới tạo đợi thanh toán)
        currentOrders.forEach(locOrd => {
          if (!locOrd) return;
          const locKey = String(locOrd.order_code || locOrd.id || '');
          if (!locKey) return;
          if (mergedOrdersMap.has(locKey)) {
            const remOrd = mergedOrdersMap.get(locKey);
            mergedOrdersMap.set(locKey, { ...locOrd, ...remOrd });
          } else {
            if (locOrd.status !== 'cancelled' && !locOrd.deleted) {
              mergedOrdersMap.set(locKey, locOrd);
            }
          }
        });

        const activeOrders = Array.from(mergedOrdersMap.values());
        activeOrders.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));

        this.save('orders', activeOrders);

        // Tự động đồng bộ quyền sở hữu Thư viện và Bản quyền từ đơn hàng cho mọi máy tính
        this.reconcilePurchasesAndLicensesFromOrders();

        if (window.storeApp) {
          if (document.getElementById('libraryView') && !document.getElementById('libraryView').classList.contains('hidden')) {
            window.storeApp.renderUserLibrary();
          }
          if (document.getElementById('licenseView') && !document.getElementById('licenseView').classList.contains('hidden')) {
            window.storeApp.renderUserLicenses();
          }
        }
        if (window.adminPanel && window.adminPanel.currentTab === 'orders') {
          window.adminPanel.render();
        }

        return activeOrders;
      }
    } catch (err) {
      console.warn('[Fetch Remote Orders] Lỗi tải đơn hàng:', err.message);
    }
    return this.getOrders();
  }

  /**
   * TẢI YÊU CẦU THIẾT KẾ CUSTOM TỪ MÁY CHỦ GITHUB VỀ
   */
  async fetchRemoteCustomRequests() {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token) return this.getCustomRequests();

    try {
      const res = await fetch(`${this.GH_PROXY}/issues?state=all&per_page=100&t=${Date.now()}`, {
        headers: {
          'Authorization': `Bearer ${this.authToken()}`
        }
      });

      if (res.ok) {
        const issues = await res.json();
        const remoteRequests = [];

        for (const issue of issues) {
          if (issue.title && issue.title.startsWith('[CUSTOM REQUEST]') && issue.body) {
            const match = issue.body.match(/<!-- REQUEST_DATA_JSON_START -->(.*?)<!-- REQUEST_DATA_JSON_END -->/s);
            if (match) {
              try {
                const reqData = JSON.parse(match[1]);
                reqData.github_issue_number = issue.number;
                if (issue.state === 'closed') {
                  reqData.status = 'completed';
                }
                remoteRequests.push(reqData);
              } catch (e) {}
            }
          }
        }

        if (remoteRequests.length > 0) {
          let localRequests = this.get('custom_requests') || [];
          remoteRequests.forEach(remReq => {
            const idx = localRequests.findIndex(loc => loc.id === remReq.id || (loc.title === remReq.title && loc.customer_name === remReq.customer_name));
            if (idx >= 0) {
              localRequests[idx] = { ...localRequests[idx], ...remReq };
            } else {
              localRequests.unshift(remReq);
            }
          });
          this.save('custom_requests', localRequests);
          return localRequests;
        }
      }
    } catch (err) {
      console.warn('[Fetch Remote Requests] Lỗi tải yêu cầu:', err.message);
    }
    return this.getCustomRequests();
  }

  /**
   * TỰ ĐỘNG ĐỒNG BỘ THƯ VIỆN & BẢN QUYỀN TỪ CÁC ĐƠN HÀNG ĐÃ THANH TOÁN (STATUS = PAID)
   * Đảm bảo bất kể mua trên máy tính nào, khi sang máy tính khác đăng nhập đều thấy đủ 100%
   */
  reconcilePurchasesAndLicensesFromOrders() {
    const orders = this.get('orders') || [];
    const paidOrders = orders.filter(o => o.status === 'paid');
    if (paidOrders.length === 0) return;

    let purchases = this.get('user_purchases') || [];
    let licenses = this.get('licenses') || [];
    let purchasesChanged = false;
    let licensesChanged = false;

    paidOrders.forEach(order => {
      const userId = order.user_id || 'acc-guest';
      const userEmail = (order.user_email || '').toLowerCase().trim();
      const userName = order.user_name || 'Khách hàng';
      const paidDate = order.paid_at || order.created_at || new Date().toISOString();

      (order.items || []).forEach(item => {
        // 1. Đồng bộ vào user_purchases (Thư Viện Của Tôi cho MỌI loại sản phẩm)
        const purchaseId = `pur-${order.id}-${item.product_id}`;
        const hasPur = purchases.some(p => 
          (p.id === purchaseId) ||
          ((p.user_id === userId || (userEmail && p.user_email && p.user_email.toLowerCase().trim() === userEmail)) && p.product_id === item.product_id)
        );

        if (!hasPur) {
          purchases.unshift({
            id: purchaseId,
            user_id: userId,
            user_email: userEmail,
            user_name: userName,
            product_id: item.product_id,
            product_name: item.name,
            product_type: item.product_type || 'tool',
            order_id: order.id,
            order_code: order.order_code,
            purchase_date: paidDate,
            is_active: true
          });
          purchasesChanged = true;
        }

        // 2. Đồng bộ vào licenses (Bản Quyền Của Tôi cho Revit Tools Add-in)
        if (item.product_type === 'tool') {
          // Lấy key đã lưu từ đơn hàng hoặc tạo key chuẩn cố định
          let licenseKey = null;
          if (order.licenses && Array.isArray(order.licenses)) {
            const matchedKey = order.licenses.find(k => k.name === item.name || k.product_id === item.product_id || k.key);
            if (matchedKey) licenseKey = matchedKey.key;
          }
          if (!licenseKey) {
            const safeCode = (order.order_code || '888888').toString().padStart(6, '0');
            const hashPart = Math.abs(item.product_id.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) * 31).toString(36).toUpperCase().padStart(4, 'X');
            licenseKey = `DSMEP-${safeCode}-${hashPart}-PRO`;
          }

          const licId = `lic-${order.id}-${item.product_id}`;
          const normKey = licenseKey.trim().toUpperCase();
          const hasLic = licenses.some(l => 
            (l.id === licId) ||
            (l.license_key && l.license_key.trim().toUpperCase() === normKey) ||
            ((l.user_id === userId || (userEmail && l.user_email && l.user_email.toLowerCase().trim() === userEmail)) && l.product_id === item.product_id && (l.order_id === order.id || !l.order_id))
          );

          if (!hasLic) {
            // Kiểm tra bảo vệ: Nếu license hoặc key này đã bị xóa thì tuyệt đối không tự ý hồi sinh lại
            if (this.batchSync && (this.batchSync.isLicenseDeleted(licId) || this.batchSync.isLicenseDeleted(licenseKey) || this.batchSync.isLicenseDeleted(normKey))) {
              return;
            }

            const prod = this.getProductById(item.product_id);
            const fileUrl = (prod && prod.metadata && prod.metadata.file_url) || (item.metadata && item.metadata.file_url) || '';

            // Kiểm tra xem key này đã từng có cấu hình trong vault hoặc license cũ chưa để bảo toàn ngày gia hạn và slot máy
            let vaultData = {};
            try {
              vaultData = JSON.parse(localStorage.getItem('revit_licenses_vault') || '{}');
            } catch (e) {}
            const vData = vaultData[normKey] || null;

            const defaultExpiry = new Date(paidDate);
            if (item.billing_cycle === 'monthly') {
              defaultExpiry.setMonth(defaultExpiry.getMonth() + 1);
            } else if (item.billing_cycle === 'lifetime' || item.billing_cycle === 'one_time') {
              defaultExpiry.setFullYear(defaultExpiry.getFullYear() + 50);
            } else {
              defaultExpiry.setFullYear(defaultExpiry.getFullYear() + 1);
            }

            const finalExpiry = (vData && vData.expiry_date) ? vData.expiry_date : defaultExpiry.toISOString();
            const finalSlots = (vData && (vData.max_machines || vData.max_accounts)) ? Number(vData.max_machines || vData.max_accounts) : (item.max_machines || 2);
            const finalPlanName = (vData && vData.plan_name) || item.package_name || item.name;
            const finalModules = (vData && vData.allowed_modules) || item.allowed_modules || ['MEP-ALL'];

            const newLicObj = {
              id: licId,
              license_key: licenseKey,
              user_id: userId,
              user_name: userName,
              user_email: userEmail,
              company: order.company || 'Cá nhân',
              product_id: item.product_id,
              order_id: order.id,
              order_code: order.order_code,
              product_name: item.name,
              plan_name: finalPlanName,
              allowed_modules: finalModules,
              download_url: fileUrl,
              subscription_type: item.billing_cycle || 'yearly',
              max_machines: finalSlots,
              max_accounts: finalSlots,
              status: (vData && vData.status) || 'active',
              start_date: paidDate,
              expiry_date: finalExpiry,
              activations: (vData && vData.activations) || []
            };

            licenses.unshift(newLicObj);
            licensesChanged = true;

            // Đảm bảo đưa vào vault và queue đồng bộ lên GitHub
            if (!vaultData[normKey]) {
              vaultData[normKey] = {
                allowed_modules: finalModules,
                plan_name: finalPlanName,
                expiry_date: finalExpiry,
                max_accounts: finalSlots,
                max_machines: finalSlots,
                status: 'active',
                registered_accounts: [],
                updated_at: new Date().toISOString()
              };
              localStorage.setItem('revit_licenses_vault', JSON.stringify(vaultData));
            }
            if (typeof this.queueLicenseUpdate === 'function') {
              this.queueLicenseUpdate(newLicObj);
            }
          }
        }
      });
    });

    if (purchasesChanged) {
      this.save('user_purchases', purchases);
      console.log(`[Reconcile] Đã đồng bộ ${purchases.length} quyền sở hữu Thư viện từ đơn hàng.`);
    }
    if (licensesChanged) {
      this.save('licenses', licenses);
      console.log(`[Reconcile] Đã đồng bộ ${licenses.length} bản quyền Revit Tools từ đơn hàng.`);
    }
  }

  getUserPurchases(userId) {
    if (!userId) {
      const user = (window.authManager && window.authManager.getCurrentUser()) || null;
      if (!user) return [];
      userId = user.id;
    }
    const user = (window.authManager && window.authManager.getCurrentUser()) || null;
    const userEmail = (user && user.email) ? user.email.toLowerCase().trim() : null;

    // Nguồn chân lý duy nhất (Single Source of Truth) là các đơn hàng đã thanh toán thành công
    const orders = this.get('orders') || [];
    const paidOrders = orders.filter(o => {
      if (o.status !== 'paid') return false;
      const oEmail = (o.user_email || '').toLowerCase().trim();
      const matchId = (o.user_id && o.user_id !== 'acc-guest' && o.user_id === userId);
      const matchEmail = (userEmail && oEmail && oEmail === userEmail);
      return matchId || matchEmail;
    });

    const userPurchasesMap = new Map();
    paidOrders.forEach(o => {
      (o.items || []).forEach(item => {
        if (!item || !item.product_id) return;
        if (!userPurchasesMap.has(item.product_id)) {
          userPurchasesMap.set(item.product_id, {
            id: `pur-${o.id}-${item.product_id}`,
            user_id: userId,
            user_email: userEmail,
            product_id: item.product_id,
            product_name: item.name,
            product_type: item.product_type || 'tool',
            order_id: o.id,
            order_code: o.order_code,
            purchase_date: o.paid_at || o.created_at,
            is_active: true
          });
        }
      });
    });

    // Bổ sung các sản phẩm trong cache user_purchases nếu khớp đúng ID/Email người dùng hiện tại
    const cachedPurchases = this.get('user_purchases') || [];
    cachedPurchases.forEach(p => {
      if (!p || !p.product_id) return;
      const pEmail = (p.user_email || '').toLowerCase().trim();
      const matchId = (p.user_id && p.user_id !== 'acc-guest' && p.user_id === userId);
      const matchEmail = (userEmail && pEmail && pEmail === userEmail);
      if ((matchId || matchEmail) && !userPurchasesMap.has(p.product_id)) {
        userPurchasesMap.set(p.product_id, p);
      }
    });

    return Array.from(userPurchasesMap.values());
  }

  hasPurchasedProduct(userId, productId) {
    if (!userId || !productId) return false;

    const user = (window.authManager && window.authManager.getCurrentUser()) || null;
    const userEmail = (user && user.email) ? user.email.toLowerCase().trim() : null;

    // LƯU Ý BẢO MẬT: Bỏ Admin bypass ở đây để đảm bảo tài khoản Admin chỉ thấy "Đã sở hữu"
    // đối với các sản phẩm do chính Admin đặt mua (không nhìn thấy nhầm sản phẩm của khách)

    // 1. Kiểm tra trực tiếp trong danh sách đơn hàng đã thanh toán (Single Source of Truth)
    const orders = this.get('orders') || [];
    const inOrders = orders.some(o => {
      if (o.status !== 'paid') return false;
      const oEmail = (o.user_email || '').toLowerCase().trim();
      const matchId = (o.user_id && o.user_id !== 'acc-guest' && o.user_id === userId);
      const matchEmail = (userEmail && oEmail && oEmail === userEmail);
      if (!matchId && !matchEmail) return false;
      return (o.items || []).some(item => item && item.product_id === productId);
    });
    if (inOrders) return true;

    // 2. Kiểm tra trong danh sách user_purchases (phải khớp đúng tài khoản)
    const inPurchases = (this.get('user_purchases') || []).some(p => {
      const pEmail = (p.user_email || '').toLowerCase().trim();
      const matchId = (p.user_id && p.user_id !== 'acc-guest' && p.user_id === userId);
      const matchEmail = (userEmail && pEmail && pEmail === userEmail);
      return (matchId || matchEmail) && p.product_id === productId && p.is_active;
    });
    if (inPurchases) return true;

    // 3. Kiểm tra trong danh sách licenses hoạt động (cho Revit tools)
    const inLicenses = (this.get('licenses') || []).some(l => {
      const lEmail = (l.user_email || '').toLowerCase().trim();
      const matchId = (l.user_id && l.user_id !== 'acc-guest' && l.user_id === userId);
      const matchEmail = (userEmail && lEmail && lEmail === userEmail);
      return (matchId || matchEmail) && l.product_id === productId && l.status === 'active';
    });
    if (inLicenses) return true;

    return false;
  }

  addPurchase(purchase) {
    const purchases = this.get('user_purchases');
    if (!purchases.some(p => p.user_id === purchase.user_id && p.product_id === purchase.product_id)) {
      purchases.unshift(purchase);
      this.save('user_purchases', purchases);
    }
  }

  getLicenses(userId = null) {
    const user = (window.authManager && window.authManager.getCurrentUser()) || null;
    const userEmail = (user && user.email) ? user.email.toLowerCase().trim() : null;
    const userName = (user && user.username) ? user.username.toLowerCase().trim() : null;

    // Nếu là Admin (Chủ sở hữu hệ thống), trả về toàn bộ bản quyền hệ thống & Vault
    // để Admin kiểm tra và quản lý mọi máy trạm / thiết bị kích hoạt từ các Tools
    if (user && user.role === 'admin') {
      return this.get('licenses') || [];
    }

    if (!userId) {
      if (!user) return [];
      userId = user.id;
    }

    // Nguồn chân lý: Các đơn hàng tool đã thanh toán thành công của chính người dùng này
    const orders = this.get('orders') || [];
    const paidOrders = orders.filter(o => {
      if (o.status !== 'paid') return false;
      const oEmail = (o.user_email || '').toLowerCase().trim();
      const matchId = (o.user_id && o.user_id !== 'acc-guest' && o.user_id === userId);
      const matchEmail = (userEmail && oEmail && oEmail === userEmail);
      return matchId || matchEmail;
    });

    const storedLicenses = this.get('licenses') || [];
    const userLicensesMap = new Map();

    paidOrders.forEach(o => {
      (o.items || []).forEach(item => {
        if (!item || item.product_type !== 'tool' || !item.product_id) return;
        if (userLicensesMap.has(item.product_id)) return;

        const licId = `lic-${o.id}-${item.product_id}`;
        const existingLic = storedLicenses.find(l => 
          l.id === licId || 
          (l.order_id === o.id && l.product_id === item.product_id) ||
          (l.order_code === o.order_code && l.product_id === item.product_id)
        );

        if (existingLic) {
          userLicensesMap.set(item.product_id, existingLic);
        } else {
          let licenseKey = null;
          if (o.licenses && Array.isArray(o.licenses)) {
            const matchedKey = o.licenses.find(k => k.name === item.name || k.product_id === item.product_id);
            if (matchedKey) licenseKey = matchedKey.key;
          }
          if (!licenseKey) {
            const safeCode = (o.order_code || '888888').toString().padStart(6, '0');
            const hashPart = Math.abs(item.product_id.split('').reduce((acc, c) => acc + c.charCodeAt(0), 0) * 31).toString(36).toUpperCase().padStart(4, 'X');
            licenseKey = `DSMEP-${safeCode}-${hashPart}-PRO`;
          }

          const prod = this.getProductById(item.product_id);
          const fileUrl = (prod && prod.metadata && prod.metadata.file_url) || (item.metadata && item.metadata.file_url) || '';

          const paidDate = o.paid_at || o.created_at || new Date().toISOString();
          const expiryDate = new Date(paidDate);
          if (item.billing_cycle === 'monthly') {
            expiryDate.setMonth(expiryDate.getMonth() + 1);
          } else if (item.billing_cycle === 'lifetime' || item.billing_cycle === 'one_time') {
            expiryDate.setFullYear(expiryDate.getFullYear() + 50);
          } else {
            expiryDate.setFullYear(expiryDate.getFullYear() + 1);
          }

          const newLic = {
            id: licId,
            license_key: licenseKey,
            user_id: userId,
            user_name: o.user_name || (user && user.full_name) || 'Khách hàng',
            user_email: userEmail || o.user_email,
            product_id: item.product_id,
            order_id: o.id,
            order_code: o.order_code,
            product_name: item.name,
            download_url: fileUrl,
            subscription_type: item.billing_cycle || 'yearly',
            max_machines: 2,
            status: 'active',
            start_date: paidDate,
            expiry_date: expiryDate.toISOString(),
            activations: [],
            registered_accounts: []
          };
          userLicensesMap.set(item.product_id, newLic);
          storedLicenses.unshift(newLic);
        }
      });
    });

    // Bổ sung các license trong storage nếu khớp ID, Email, Username, hoặc danh sách thiết bị đã kích hoạt
    storedLicenses.forEach(l => {
      if (!l || !l.license_key) return;
      const lEmail = (l.user_email || '').toLowerCase().trim();
      const lUser = (l.user_name || '').toLowerCase().trim();
      const matchId = (l.user_id && l.user_id !== 'acc-guest' && l.user_id === userId);
      const matchEmail = Boolean(userEmail && lEmail && lEmail === userEmail);
      const matchUsername = Boolean(userName && lUser && (lUser === userName || lUser.includes(userName)));
      
      // Khớp từ danh sách máy trạm đăng ký (registered_accounts) từ tools / phần mềm
      const matchReg = Array.isArray(l.registered_accounts) && l.registered_accounts.some(r => {
        const rUser = (r.username || '').toLowerCase().trim();
        return (userName && rUser === userName) || (userEmail && rUser === userEmail);
      });

      // Khớp từ danh sách activations
      const matchAct = Array.isArray(l.activations) && l.activations.some(a => {
        const aUser = (a.username || '').toLowerCase().trim();
        return (userName && aUser === userName) || (userEmail && aUser === userEmail);
      });

      const mapKey = l.id || l.license_key;
      if ((matchId || matchEmail || matchUsername || matchReg || matchAct) && !userLicensesMap.has(mapKey)) {
        userLicensesMap.set(mapKey, l);
      }
    });

    // Lưu lại license mới nếu có phát sinh
    this.save('licenses', storedLicenses);

    return Array.from(userLicensesMap.values());
  }

  addLicense(license) {
    const licenses = this.get('licenses');
    licenses.unshift(license);
    this.save('licenses', licenses);
  }

  updateLicense(license) {
    const licenses = this.get('licenses');
    const idx = licenses.findIndex(l => l.id === license.id);
    if (idx >= 0) {
      licenses[idx] = license;
      this.save('licenses', licenses);
    }
  }

  /**
   * Xóa vĩnh viễn License khỏi danh sách lưu trữ DataStore
   */
  deleteLicense(licenseId) {
    let licenses = this.get('licenses') || [];
    const idOrKey = String(licenseId).trim().toUpperCase();
    const initialLen = licenses.length;
    licenses = licenses.filter(l => {
      const matchId = l.id && String(l.id).trim().toUpperCase() === idOrKey;
      const matchKey = l.license_key && String(l.license_key).trim().toUpperCase() === idOrKey;
      return !matchId && !matchKey;
    });
    this.save('licenses', licenses);
    if (this.batchSync) {
      this.batchSync.recordLicenseTombstone(idOrKey);
    }
    return licenses.length !== initialLen;
  }

  /**
   * Đồng bộ xóa License khỏi Node server, Cloudflare Worker và GitHub repository
   */
  async deleteLicenseFromRemote(licOrKey) {
    const key = typeof licOrKey === 'string' ? licOrKey : (licOrKey.license_key || '');
    if (!key) return;
    const upperKey = key.trim().toUpperCase();

    // Nếu có hàng đợi đệm chống nghẽn, gom thao tác trong 15s thành 1 lần cập nhật
    if (this.batchSync) {
      this.batchSync.queueLicenseBatchDeletion([upperKey]);
      return { success: true, queued: true };
    }

    // 1. Đồng bộ lên Node server local (nếu dev server chạy)
    try {
      await fetch('/api/v1/license/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ license_key: upperKey })
      });
    } catch(e) {}

    // 2. Đồng bộ lên Cloudflare Worker trung tâm
    try {
      await fetch('https://revit-store-api.revit-store-hub.workers.dev/api/v1/license/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${(window.dataStore && window.dataStore.authToken) ? window.dataStore.authToken() : ''}` },
        body: JSON.stringify({ license_key: upperKey })
      });
    } catch(e) {}

    // 3. Đồng bộ xóa khỏi GitHub Repo data/licenses_vault.json
    try {
      await this.syncLicensesVaultToGitHub(null, upperKey);
    } catch(e) {}
  }

  /**
   * Lấy danh sách tất cả các License thuộc về một tài khoản cụ thể
   */
  getLicensesByAccount(account) {
    if (!account) return [];
    const allLicenses = this.get('licenses') || [];
    const accEmail = (account.email || '').toLowerCase().trim();
    return allLicenses.filter(l => {
      const matchId = l.user_id && l.user_id === account.id;
      const matchEmail = l.user_email && l.user_email.toLowerCase().trim() === accEmail;
      return matchId || matchEmail;
    });
  }

  /**
   * Danh mục tất cả các module có thể cấp phép trong hệ thống
   */
  getModuleCatalog() {
    const defaultModules = [
      { code: 'MEP-DUCT', name: 'Ds Duct Tools (Ống Gió)', short_name: 'Duct', icon: '❄️', desc: 'Thiết kế, chia miệng gió, trở lực HVAC, tính tải lạnh' },
      { code: 'MEP-PIPE', name: 'Ds Pipe Tools (Ống Nước)', short_name: 'Pipe', icon: '🚰', desc: 'Đường ống cấp thoát nước, Smart Valve, Geberit' },
      { code: 'MEP-SHEET', name: 'Ds Sheet Manager (Bản Vẽ)', short_name: 'Sheet', icon: '📑', desc: 'Quản lý, xuất hàng loạt PDF/DWG/NWC chuẩn ISO' },
      { code: 'MEP-FIRE', name: 'Ds Fire Protection (PCCC)', short_name: 'Fire', icon: '🧯', desc: 'Đầu phun sprinkler tự động, van cứu hỏa, tính thủy lực' },
      { code: 'MEP-ELEC', name: 'Ds Electrical Tools (Điện)', short_name: 'Elec', icon: '⚡', desc: 'Máng cáp, ống luồn dây điện, thiết bị chiếu sáng' },
      { code: 'MEP-AI', name: 'Ds AI Family & MCP (AI)', short_name: 'AI', icon: '🤖', desc: 'Trợ lý AI, tạo family tự động từ ảnh & prompt' },
      { code: 'PHẦN MỀM QUẢN LÝ CÔNG VIỆC', name: 'PHẦN MỀM QUẢN LÝ CÔNG VIỆC', short_name: 'TaskApp', icon: '📋', desc: 'Quản lý và theo dõi công việc MEP, Revision, Deadline' },
      { code: 'TASK-APP', name: 'Task Management App', short_name: 'Task', icon: '📋', desc: 'Quản lý công việc MEP (Desktop App)' }
    ];
    const saved = this.get('module_catalog');
    if (!saved || !saved.length) {
      this.save('module_catalog', defaultModules);
      return defaultModules;
    }
    return saved;
  }

  saveModuleCatalog(modules) {
    this.save('module_catalog', modules);
  }

  addModuleToCatalog(mod) {
    const list = this.getModuleCatalog();
    if (list.some(m => m.code.toUpperCase() === mod.code.toUpperCase())) {
      throw new Error(`Mã module ${mod.code} đã tồn tại trong danh mục!`);
    }
    list.push(mod);
    this.saveModuleCatalog(list);
    return list;
  }

  /**
   * Danh mục các Gói Bản Quyền niêm yết bán trên cửa hàng và cấp phép
   */
  getPackagePresets() {
    const defaultPresets = [
      {
        id: 'pkg_vip',
        name: 'Gói Full VIP (Tất Cả Tools)',
        code_tag: 'VIP-ALL',
        modules: ['MEP-ALL'],
        badge: '⭐ VIP Toàn Năng',
        desc: 'Mở khóa không giới hạn toàn bộ công cụ Duct, Pipe, Sheet, Fire, Elec & Trợ Lý AI'
      },
      {
        id: 'pkg_duct_pipe',
        name: 'Combo Cơ Điện Lạnh (Duct + Pipe)',
        code_tag: 'COMBO-DUCT-PIPE',
        modules: ['MEP-DUCT', 'MEP-PIPE'],
        badge: '❄️+🚰 Combo Khuyên Dùng',
        desc: 'Tối ưu cho kỹ sư HVAC và Cấp Thoát Nước (Ống Gió & Ống Nước BIM)'
      },
      {
        id: 'pkg_duct_elec',
        name: 'Combo HVAC & Điện (Duct + Elec)',
        code_tag: 'COMBO-DUCT-ELEC',
        modules: ['MEP-DUCT', 'MEP-ELEC'],
        badge: '❄️+⚡ Combo Cơ Điện',
        desc: 'Kết hợp vẽ ống gió thông gió lạnh và thang máng cáp, chiếu sáng điện'
      },
      {
        id: 'pkg_duct_only',
        name: 'Gói Lẻ - Ds Duct Tool',
        code_tag: 'SINGLE-DUCT',
        modules: ['MEP-DUCT'],
        badge: '❄️ Tiết Kiệm',
        desc: 'Dành riêng cho kỹ sư chuyên thiết kế mô hình hệ thống ống gió'
      },
      {
        id: 'pkg_pipe_only',
        name: 'Gói Lẻ - Ds Pipe Tool',
        code_tag: 'SINGLE-PIPE',
        modules: ['MEP-PIPE'],
        badge: '🚰 Tiết Kiệm',
        desc: 'Dành riêng cho kỹ sư chuyên thiết kế & thi công hệ đường ống nước'
      }
    ];
    const saved = this.get('package_presets');
    if (!saved || !saved.length) {
      this.save('package_presets', defaultPresets);
      return defaultPresets;
    }
    return saved;
  }

  savePackagePresets(presets) {
    this.save('package_presets', presets);
  }

  addPackagePreset(pkg) {
    const list = this.getPackagePresets();
    pkg.id = pkg.id || ('pkg-' + Date.now().toString(16));
    list.push({
      id: pkg.id,
      name: pkg.name || 'Gói Bản Quyền Tùy Chỉnh',
      code_tag: pkg.code_tag || ('PKG-' + Date.now().toString(16).toUpperCase()),
      modules: Array.isArray(pkg.modules) && pkg.modules.length > 0 ? pkg.modules : ['MEP-ALL'],
      badge: pkg.badge || '✨ Gói Mới',
      desc: pkg.desc || ''
    });
    this.savePackagePresets(list);
    return list;
  }

  deletePackagePreset(pkgId) {
    let list = this.getPackagePresets();
    list = list.filter(p => p.id !== pkgId);
    this.savePackagePresets(list);
    return list;
  }

  logDownload(log) {
    const logs = this.get('download_logs');
    logs.unshift(log);
    this.save('download_logs', logs);
  }

  /**
   * ============================================================================
   * SUPABASE CLOUD CONNECTOR (BƯỚC 2: PRODUCTION INTEGRATION)
   * ============================================================================
   */
  setSupabaseConfig(url, anonKey) {
    if (url && anonKey) {
      localStorage.setItem('revit_hub_supabase_url', url);
      localStorage.setItem('revit_hub_supabase_anon_key', anonKey);
      window.SUPABASE_CONFIG = { url, anonKey };
      return true;
    }
    return false;
  }

  getSupabaseConfig() {
    return {
      url: localStorage.getItem('revit_hub_supabase_url') || '',
      anonKey: localStorage.getItem('revit_hub_supabase_anon_key') || ''
    };
  }

  isSupabaseConnected() {
    const cfg = this.getSupabaseConfig();
    return Boolean(cfg.url && cfg.anonKey);
  }

  async fetchFromSupabase(table, query = '') {
    const cfg = this.getSupabaseConfig();
    if (!cfg.url || !cfg.anonKey) return null;

    try {
      const res = await fetch(`${cfg.url}/rest/v1/${table}${query}`, {
        headers: {
          'apikey': cfg.anonKey,
          'Authorization': `Bearer ${cfg.anonKey}`
        }
      });
      if (res.ok) return await res.json();
    } catch (e) {
      console.warn('[Supabase Sync] Lỗi kết nối cloud:', e.message);
    }
    return null;
  }

  getBankConfig() {
    const saved = this.get('bank_config');
    if (saved && saved.accountNo) return saved;
    return {
      bankId: '970422', // MB Bank
      bankName: 'Ngân hàng TMCP Quân Đội (MB Bank)',
      accountNo: '0908123456',
      accountName: 'DOAN THANH SON',
      template: 'compact2'
    };
  }

  async saveBankConfig(config) {
    this.save('bank_config', config);
    // Tự động đẩy file cấu hình lên GitHub để mọi máy tính người dùng truy cập web đều nhận STK mới
    return await this.syncBankConfigToGitHub(config);
  }

  /**
   * CẤU HÌNH 3 THẺ TRỤ CỘT TRANG CHỦ (REVIT TOOLS, FAMILY & TEMPLATE, THUÊ VIẾT TOOLS)
   * Cho phép Admin đổi Icon, Tiêu đề, Badge, Mô tả, Hình ảnh và Nút CTA
   */
  getDefaultPillarsConfig() {
    return {
      tools: {
        id: 'tools',
        badge: 'Revit Add-in',
        badge_class: 'badge-tool',
        icon: '⚙️',
        title: 'Revit Tools',
        description: 'Bộ công cụ tiện ích tự động hóa thiết kế, tối ưu 90% thời gian xử lý MEP né dầm né cột, xuất hồ sơ ISO 19650 và rải thép tự động. Quản lý bản quyền linh hoạt theo máy tính.',
        media: 'assets/card_tools.jpg',
        cta: 'Khám Phá Công Cụ',
        target_pillar: 'tools'
      },
      family_template: {
        id: 'family_template',
        badge: 'Family & Template',
        badge_class: 'badge-family',
        icon: '📦',
        title: 'Family & Template',
        description: 'Thư viện Family RFA chuẩn LOD 350 đầy đủ tham số catalog TCVN/quốc tế và bộ File Template (.RTE) mẫu dự án thiết lập sẵn View Template, Pipe/Duct System, Filter màu đồng bộ.',
        media: 'assets/card_family.jpg',
        cta: 'Xem Thư Viện & File Mẫu',
        target_pillar: 'family_template'
      },
      custom_service: {
        id: 'custom_service',
        badge: 'Dịch Vụ Theo Yêu Cầu',
        badge_class: 'badge-custom',
        icon: '✍️',
        title: 'Thuê Viết Tools & Tạo Template',
        description: 'Nhận lập trình Add-in Revit C# .NET chuyên sâu theo quy trình riêng của từng văn phòng. Xây dựng bộ Template BIM đồng bộ 100% tiêu chuẩn doanh nghiệp và đào tạo chuyển giao.',
        media: 'assets/card_custom.jpg',
        cta: 'Gửi Yêu Cầu Đặt Hàng',
        target_pillar: 'custom_service'
      }
    };
  }

  getPillarsConfig() {
    const saved = this.get('pillars_config');
    if (saved && saved.tools && saved.family_template && saved.custom_service) {
      return saved;
    }
    return this.getDefaultPillarsConfig();
  }

  async savePillarsConfig(config) {
    this.save('pillars_config', config);
    // Tự động đẩy file cấu hình lên máy chủ trung tâm
    return await this.syncPillarsConfigToGitHub(config);
  }

  async fetchRemotePillarsConfig() {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    const path = 'revit-store-hub/data/pillars_config.json';

    // 1. Ưu tiên cao nhất: Lấy trực tiếp từ GitHub Contents API (0 giây cache, thời gian thực 100%)
    if (token) {
      try {
        const res = await fetch(`${this.GH_PROXY}/contents/${path}?ref=main&t=${Date.now()}`, {
          headers: {
            'Authorization': `Bearer ${this.authToken()}`
          },
          cache: 'no-store'
        });
        if (res.ok) {
          const fileData = await res.json();
          const remotePillars = this.decodeGitHubContent(fileData);
          if (remotePillars && remotePillars.tools) {
            this.save('pillars_config', remotePillars);
            if (window.storeApp && typeof window.storeApp.renderPillars === 'function') {
              window.storeApp.renderPillars();
            }
            return remotePillars;
          }
        }
      } catch (e) {}
    }

    // 2. Dự phòng: raw.githubusercontent.com và file tĩnh data/pillars_config.json
    const candidateUrls = [
      `https://raw.githubusercontent.com/${owner}/${repo}/main/${path}?t=${Date.now()}`,
      `data/pillars_config.json?t=${Date.now()}`
    ];

    for (const url of candidateUrls) {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        if (res.ok) {
          const remotePillars = await res.json();
          if (remotePillars && remotePillars.tools) {
            this.save('pillars_config', remotePillars);
            if (window.storeApp && typeof window.storeApp.renderPillars === 'function') {
              window.storeApp.renderPillars();
            }
            return remotePillars;
          }
        }
      } catch (err) {}
    }
    return this.getPillarsConfig();
  }

  async syncPillarsConfigToGitHub(config) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    const path = 'revit-store-hub/data/pillars_config.json';
    if (!token) return { success: false, message: 'Chưa cấu hình GitHub Token' };

    try {
      const apiUrl = `${this.GH_PROXY}/contents/${path}`;
      let sha = null;
      try {
        const getRes = await fetch(apiUrl + `?ref=main&t=${Date.now()}`, {
          headers: {
            'Authorization': `Bearer ${this.authToken()}`
          }
        });
        if (getRes.ok) {
          const fileData = await getRes.json();
          sha = fileData.sha;
        }
      } catch (e) {}

      const jsonStr = JSON.stringify(config, null, 2);
      const utf8Bytes = new TextEncoder().encode(jsonStr);
      let binary = '';
      for (let i = 0; i < utf8Bytes.length; i++) {
        binary += String.fromCharCode(utf8Bytes[i]);
      }
      const base64Content = btoa(binary);

      const putBody = {
        message: `Admin update homepage 3 pillars config (icons, titles, descriptions)`,
        content: base64Content,
        branch: 'main'
      };
      if (sha) putBody.sha = sha;

      const putRes = await fetch(apiUrl, {
        method: 'PUT',
        headers: {
          'Authorization': `Bearer ${this.authToken()}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(putBody)
      });

      return { success: putRes.ok };
    } catch (err) {
      return { success: false, message: err.message };
    }
  }

  /**
   * DỌN DẸP TOÀN BỘ TÀI KHOẢN ẢO MẶC ĐỊNH
   * Giữ lại duy nhất 1 tài khoản chính chủ của Admin (sonbigcar) và các tài khoản người dùng đăng ký thật
   */
  cleanupDummyAccounts() {
    const dummyIds = ['acc-admin-02', 'acc-user-01', 'acc-user-02', 'acc-user-03'];
    const dummyEmails = ['admin@revitstore.vn', 'engineer.bim@gmail.com', 'nguyen.hvac@vinabim.com', 'tran.arc@designstudio.vn'];
    let accounts = this.getAccounts();
    accounts = accounts.filter(a => !dummyIds.includes(a.id) && !dummyEmails.includes(a.email));

    // Đảm bảo tài khoản sonbigcar luôn tồn tại và có mật khẩu
    const adminAcc = accounts.find(a => a.username === 'sonbigcar' || a.email === 'admin@doanson.com');
    if (!adminAcc) {
      accounts.unshift({
        id: 'acc-admin-01',
        email: 'admin@doanson.com',
        username: 'sonbigcar',
        full_name: 'Đoàn Thanh Sơn (Admin)',
        phone: '0908123456',
        company: 'DoanSon BIM Studio',
        role: 'admin',
        status: 'active',
        created_at: '2026-01-01T00:00:00Z',
        orders_count: 0
      });
    } else {
      adminAcc.role = 'admin';
    }
    this.save('accounts', accounts);
    return accounts;
  }

  /**
   * TỰ ĐỘNG UPLOAD FILE PHẦN MỀM / BỘ CÀI ĐẶT TỪ MÁY TÍNH LÊN CLOUD VAULT
   * Hỗ trợ 2 cơ chế:
   * 1. Qua backend server local /api/upload-software (Hỗ trợ file tới 2GB vào GitHub Release Vault & lưu cục bộ)
   * 2. Trực tiếp từ trình duyệt qua GitHub Contents API vào revit-store-hub/downloads/ (Hỗ trợ file <= 25MB trực tiếp trên web tĩnh)
   */
  async uploadSoftwareFile(file, onProgress) {
    if (!file) throw new Error('Chưa chọn file để tải lên.');

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const formattedSize = file.size >= 1024 * 1024 
      ? (file.size / (1024 * 1024)).toFixed(1) + ' MB' 
      : (file.size / 1024).toFixed(1) + ' KB';

    if (onProgress) onProgress(10, 'Đang chuẩn bị file...');

    // 1. Kiểm tra thử endpoint backend /api/upload-software (Local server / Node.js)
    try {
      const isLocalOrNode = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.port === '3000';
      if (isLocalOrNode) {
        return await new Promise((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('POST', `/api/upload-software?name=${encodeURIComponent(safeName)}`);
          xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
          xhr.setRequestHeader('x-file-name', encodeURIComponent(safeName));

          if (xhr.upload && onProgress) {
            xhr.upload.onprogress = (e) => {
              if (e.lengthComputable) {
                const percent = Math.min(95, Math.round((e.loaded / e.total) * 100));
                onProgress(percent, `Đang tải lên Cloud Vault: ${percent}% (${(e.loaded / 1048576).toFixed(1)} / ${(e.total / 1048576).toFixed(1)} MB)`);
              }
            };
          }

          xhr.onload = () => {
            if (xhr.status >= 200 && xhr.status < 300) {
              try {
                const res = JSON.parse(xhr.responseText);
                if (res && res.success) {
                  if (onProgress) onProgress(100, '✅ Đã tải file lên GitHub Release Vault thành công!');
                  resolve(res);
                } else {
                  reject(new Error(res.message || 'Lỗi xử lý file từ server.'));
                }
              } catch (parseErr) {
                reject(new Error('Phản hồi server không đúng định dạng.'));
              }
            } else {
              reject(new Error(`Server báo lỗi ${xhr.status}: ${xhr.statusText}`));
            }
          };

          xhr.onerror = () => reject(new Error('Mất kết nối tới server upload local.'));
          xhr.send(file);
        });
      }
    } catch (localErr) {
      console.warn('Backend upload không khả dụng, chuyển sang chế độ upload trực tiếp từ trình duyệt:', localErr);
    }

    // 2. Chế độ upload trực tiếp từ trình duyệt lên GitHub (Dành cho web tĩnh doanson.com)
    // Giới hạn GitHub Contents API là 25MB
    if (file.size > 25 * 1024 * 1024) {
      throw new Error(`Tệp "${file.name}" có dung lượng ${formattedSize} (> 25MB). Khi mở trên web tĩnh, vui lòng khởi động server local (node server.js) để upload file dung lượng lớn tới 2GB vào GitHub Release, hoặc dán link Google Drive / Cloudflare R2.`);
    }

    if (onProgress) onProgress(30, 'Đang đọc và mã hóa dữ liệu nhị phân...');
    const arrayBuffer = await file.arrayBuffer();
    
    // Chuyển ArrayBuffer sang Base64 an toàn cho chunk lớn
    let binary = '';
    const bytes = new Uint8Array(arrayBuffer);
    const chunkLength = 8192;
    for (let i = 0; i < bytes.length; i += chunkLength) {
      const slice = bytes.subarray(i, Math.min(i + chunkLength, bytes.length));
      binary += String.fromCharCode.apply(null, slice);
    }
    const base64Content = btoa(binary);

    if (onProgress) onProgress(65, 'Đang đẩy tệp lên GitHub Cloud Repository...');

    const { owner, repo, token } = this.GITHUB_CONFIG;
    let targetFileName = safeName;
    let filePath = `revit-store-hub/downloads/${targetFileName}`;

    // 1. Kiểm tra SHA nếu file đã tồn tại trên nhánh main (với no-store và timestamp chống cache)
    let sha = null;
    try {
      const getRes = await fetch(`${this.GH_PROXY}/contents/${filePath}?ref=main&t=${Date.now()}`, {
        headers: {
          'Authorization': `Bearer ${this.authToken()}`
        },
        cache: 'no-store'
      });
      if (getRes.ok) {
        const fileInfo = await getRes.json();
        if (fileInfo && fileInfo.sha) {
          sha = fileInfo.sha;
          console.log(`[Upload] Đã tìm thấy SHA của file ${targetFileName}:`, sha);
        }
      }
    } catch (checkErr) {
      console.warn('[Upload] Kiểm tra SHA trước lỗi:', checkErr);
    }

    const putBody = {
      message: `Upload software asset: ${targetFileName}`,
      content: base64Content
    };
    if (sha) putBody.sha = sha;

    let uploadRes = await fetch(`${this.GH_PROXY}/contents/${filePath}`, {
      method: 'PUT',
      headers: {
        'Authorization': `Bearer ${this.authToken()}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(putBody)
    });

    // 2. TỰ ĐỘNG KHẮC PHỤC NẾU GẶP LỖI "sha wasn't supplied" HOẶC 422/409 (Auto-Recovery)
    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      let errData = {};
      try { errData = JSON.parse(errText); } catch (e) {}
      const errMsg = (errData && errData.message) ? errData.message : errText;

      if (errMsg.includes('sha') || uploadRes.status === 422 || uploadRes.status === 409) {
        console.warn('[Upload] Phát hiện lỗi SHA từ GitHub, đang tự động lấy SHA mới nhất để cập nhật lại...');
        try {
          const reGetRes = await fetch(`${this.GH_PROXY}/contents/${filePath}?ref=main&_bust=${Date.now()}`, {
            headers: {
              'Authorization': `Bearer ${this.authToken()}`
            },
            cache: 'no-store'
          });
          if (reGetRes.ok) {
            const reInfo = await reGetRes.json();
            if (reInfo && reInfo.sha) {
              putBody.sha = reInfo.sha;
              console.log('[Upload] Thử lại PUT với SHA vừa lấy:', reInfo.sha);
              uploadRes = await fetch(`${this.GH_PROXY}/contents/${filePath}`, {
                method: 'PUT',
                headers: {
                  'Authorization': `Bearer ${this.authToken()}`,
                  'Content-Type': 'application/json'
                },
                body: JSON.stringify(putBody)
              });
            }
          }
        } catch (reErr) {
          console.error('[Upload] Lấy lại SHA thất bại:', reErr);
        }

        // Nếu vẫn không được (hoặc xung đột SHA), tạo tên phiên bản mới độc nhất
        if (!uploadRes.ok) {
          const dotIdx = safeName.lastIndexOf('.');
          const ext = dotIdx !== -1 ? safeName.substring(dotIdx) : '';
          const base = dotIdx !== -1 ? safeName.substring(0, dotIdx) : safeName;
          targetFileName = `${base}_${Date.now().toString(36)}${ext}`;
          filePath = `revit-store-hub/downloads/${targetFileName}`;
          delete putBody.sha;
          putBody.message = `Upload software asset (new version): ${targetFileName}`;

          console.log(`[Upload] Tự động tạo bản phát hành mới: ${targetFileName}`);
          uploadRes = await fetch(`${this.GH_PROXY}/contents/${filePath}`, {
            method: 'PUT',
            headers: {
              'Authorization': `Bearer ${this.authToken()}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(putBody)
          });
        }
      }

      if (!uploadRes.ok) {
        const finalErr = await uploadRes.json().catch(() => ({}));
        throw new Error(finalErr.message || errMsg || `Lỗi đẩy file lên GitHub (${uploadRes.status})`);
      }
    }

    const uploadData = await uploadRes.json();
    const downloadUrl = (uploadData.content && uploadData.content.download_url)
      ? uploadData.content.download_url
      : `https://raw.githubusercontent.com/${owner}/${repo}/main/${filePath}`;

    if (onProgress) onProgress(100, '✅ Đã tải file lên Cloud thành công!');

    return {
      success: true,
      downloadUrl: downloadUrl,
      fileName: targetFileName,
      fileSize: formattedSize,
      sizeBytes: file.size
    };
  }

  /**
   * TỐI ƯU HÓA HÌNH ẢNH (CANVAS COMPRESSION)
   * Nén ảnh kích thước lớn về kích thước chuẩn và dung lượng nhẹ để lưu trữ hoặc upload mượt mà
   */
  async optimizeImage(file, maxWidth = 1600, maxHeight = 1600, quality = 0.88) {
    if (!file) return null;
    if (file.type === 'image/svg+xml' || file.type === 'image/gif') {
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (e) => resolve({ dataUrl: e.target.result, file, width: null, height: null });
        reader.readAsDataURL(file);
      });
    }

    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxWidth || h > maxHeight) {
            const ratio = Math.min(maxWidth / w, maxHeight / h);
            w = Math.round(w * ratio);
            h = Math.round(h * ratio);
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          const outType = file.type === 'image/png' ? 'image/png' : 'image/jpeg';
          const dataUrl = canvas.toDataURL(outType, quality);
          canvas.toBlob((blob) => {
            const optimizedFile = new File([blob || file], file.name, { type: outType });
            resolve({ dataUrl, file: optimizedFile, width: w, height: h });
          }, outType, quality);
        };
        img.onerror = () => {
          resolve({ dataUrl: e.target.result, file, width: null, height: null });
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  /**
   * UPLOAD HÌNH ẢNH DƯỚI MÁY CÁ NHÂN (THUMBNAIL / MEDIA NỀN)
   * Tự động:
   * 1. Nén ảnh qua Canvas để tốc độ tải siêu tốc
   * 2. Thử đẩy lên server local /api/upload-image nếu đang chạy node
   * 3. Thử đẩy lên GitHub repository revit-store-hub/assets/uploads/ nếu có token
   * 4. Tự động dự phòng Base64 Data URL hoạt động hoàn hảo 100% trong mọi môi trường
   */
  async uploadImageFile(file, folder = 'assets/uploads') {
    if (!file) throw new Error('Chưa chọn ảnh để tải lên.');
    const safeName = 'img_' + Date.now().toString(36) + '_' + file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
    
    // Nén ảnh trước
    const optimized = await this.optimizeImage(file, 1600, 1600, 0.88);
    const fileToUpload = (optimized && optimized.file) || file;
    const dataUrl = (optimized && optimized.dataUrl) || '';

    let uploadedLocal = false;
    let uploadedGh = false;

    // 1. Thử gửi lên server Node/PowerShell local /api/upload-image (nếu dev server chạy)
    try {
      const isLocalOrNode = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || window.location.port === '3000';
      if (isLocalOrNode) {
        const res = await fetch(`/api/upload-image?name=${encodeURIComponent(safeName)}`, {
          method: 'POST',
          headers: { 'x-file-name': encodeURIComponent(safeName) },
          body: fileToUpload
        });
        if (res.ok) {
          uploadedLocal = true;
          console.log('[UploadImage] Đã lưu vào server nội bộ thành công:', safeName);
        }
      }
    } catch (e) {
      console.warn('[UploadImage] Local server upload không sẵn sàng:', e);
    }

    // 2. Đồng bộ lên GitHub Repository (để live server và GitHub Pages luôn có ảnh)
    try {
      const { owner, repo, token } = this.GITHUB_CONFIG;
      if (token && dataUrl && dataUrl.includes(',')) {
        const base64Data = dataUrl.split(',')[1];
        const filePath = `revit-store-hub/assets/uploads/${safeName}`;
        const apiUrl = `${this.GH_PROXY}/contents/${filePath}`;
        
        const ghRes = await fetch(apiUrl, {
          method: 'PUT',
          headers: {
            'Authorization': `Bearer ${this.authToken()}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            message: `Upload image asset: ${safeName}`,
            content: base64Data
          })
        });

        if (ghRes.ok) {
          uploadedGh = true;
          console.log('[UploadImage] Đã đồng bộ lên GitHub thành công:', safeName);
        }
      }
    } catch (ghErr) {
      console.warn('[UploadImage] GitHub upload không thành công:', ghErr);
    }

    if (uploadedLocal || uploadedGh) {
      return {
        success: true,
        url: `assets/uploads/${safeName}`,
        dataUrl: dataUrl,
        fileName: safeName
      };
    }

    // 3. Fallback: Data URL an toàn tuyệt đối, hiển thị và lưu trực tiếp
    return {
      success: true,
      url: dataUrl,
      dataUrl: dataUrl,
      fileName: file.name
    };
  }

  // =========================================================================
  // QUẢN LÝ DANH MỤC MODULE BẢN QUYỀN (MEP-DUCT, MEP-PIPE, MEP-ELEC...)
  // =========================================================================
  getModuleCatalog() {
    const raw = localStorage.getItem('revit_module_catalog');
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (e) {}
    }

    const defaultCatalog = [
      { code: 'MEP-ALL', name: 'Toàn Bộ Tools (Full VIP)', icon: '⭐', desc: 'Mở khóa tất cả mọi module add-in hiện có & tương lai' },
      { code: 'MEP-DUCT', name: 'Ds Duct Tools (Ống Gió HVAC)', icon: '❄️', desc: 'Vẽ ống gió, căn chỉnh, phụ kiện HVAC, phân tích lưu lượng' },
      { code: 'MEP-PIPE', name: 'Ds Pipe Tools (Ống Nước Cấp Thoát)', icon: '🚰', desc: 'Vẽ ống nước, dốc tự động, bẫy nước, kết nối thiết bị MEP' },
      { code: 'MEP-SHEET', name: 'Ds Sheet Manager (Bản Vẽ BIM)', icon: '📑', desc: 'Tạo sheet tự động, đánh số view, xuất PDF/DWG hàng loạt' },
      { code: 'MEP-FIRE', name: 'Ds Fire Protection (PCCC Sprinkler)', icon: '🧯', desc: 'Bố trí đầu phun Sprinkler, tính thủy lực chữa cháy' },
      { code: 'MEP-ELEC', name: 'Ds Electrical (Hệ Thống Điện & Cáp)', icon: '⚡', desc: 'Vẽ thang máng cáp, bảng tủ điện, tính toán phụ tải' },
      { code: 'MEP-AI', name: 'Ds AI & MCP Automation (Trợ Lý AI)', icon: '🤖', desc: 'Tự động tạo Family, kiểm tra va chạm bằng mô hình AI' },
      { code: 'PHẦN MỀM QUẢN LÝ CÔNG VIỆC', name: 'PHẦN MỀM QUẢN LÝ CÔNG VIỆC', icon: '📋', desc: 'Quản lý và theo dõi công việc MEP, Revision, Deadline' },
      { code: 'TASK-APP', name: 'Task Management App', icon: '📋', desc: 'Quản lý công việc MEP (Desktop App)' }
    ];
    localStorage.setItem('revit_module_catalog', JSON.stringify(defaultCatalog));
    return defaultCatalog;
  }

  saveModuleCatalog(catalog) {
    localStorage.setItem('revit_module_catalog', JSON.stringify(catalog));
    return catalog;
  }

  addModuleToCatalog(newMod) {
    const catalog = this.getModuleCatalog();
    const cleanCode = (newMod.code || '').trim().toUpperCase();
    if (!cleanCode) throw new Error('Mã module không được để trống!');
    
    const exists = catalog.find(m => m.code === cleanCode);
    if (exists) throw new Error(`Mã module ${cleanCode} đã tồn tại!`);

    catalog.push({
      code: cleanCode,
      name: newMod.name || cleanCode,
      icon: newMod.icon || '🧩',
      desc: newMod.desc || ''
    });
    this.saveModuleCatalog(catalog);
    return catalog;
  }

  // =========================================================================
  // QUẢN LÝ CÁC GÓI MODULE BẢN QUYỀN (PACKAGE PRESETS)
  // Khách hàng có thể chọn mua trên Web & Admin có thể đăng ký thêm gói mới
  // =========================================================================
  getPackagePresets() {
    const raw = localStorage.getItem('revit_package_presets');
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (e) {}
    }

    const defaultPackages = [
      {
        id: 'pkg_vip',
        name: 'Gói Full VIP (Tất Cả Tools)',
        code_tag: 'VIP-ALL',
        modules: ['MEP-ALL'],
        badge: '⭐ VIP Toàn Năng',
        desc: 'Mở khóa không giới hạn toàn bộ công cụ Duct, Pipe, Sheet, Fire, Elec & Trợ Lý AI.'
      },
      {
        id: 'pkg_duct_pipe',
        name: 'Combo Cơ Điện Lạnh (Duct + Pipe)',
        code_tag: 'COMBO-DUCT-PIPE',
        modules: ['MEP-DUCT', 'MEP-PIPE'],
        badge: '❄️+🚰 Combo Khuyên Dùng',
        desc: 'Tối ưu cho kỹ sư HVAC và Cấp Thoát Nước (Chuyên trị Ống Gió & Ống Nước BIM).'
      },
      {
        id: 'pkg_duct_elec',
        name: 'Combo HVAC & Điện (Duct + Elec)',
        code_tag: 'COMBO-DUCT-ELEC',
        modules: ['MEP-DUCT', 'MEP-ELEC'],
        badge: '❄️+⚡ Combo Cơ Điện',
        desc: 'Kết hợp vẽ ống gió thông gió lạnh và thang máng cáp, chiếu sáng điện nặng.'
      },
      {
        id: 'pkg_duct_only',
        name: 'Gói Lẻ - Ds Duct Tool',
        code_tag: 'SINGLE-DUCT',
        modules: ['MEP-DUCT'],
        badge: '❄️ Tiết Kiệm',
        desc: 'Dành riêng cho kỹ sư chuyên mô hình hóa & ra bản vẽ hệ thống ống gió thông gió.'
      },
      {
        id: 'pkg_pipe_only',
        name: 'Gói Lẻ - Ds Pipe Tool',
        code_tag: 'SINGLE-PIPE',
        modules: ['MEP-PIPE'],
        badge: '🚰 Tiết Kiệm',
        desc: 'Dành riêng cho kỹ sư chuyên thiết kế & thi công đường ống cấp thoát nước, cứu hỏa.'
      }
    ];

    localStorage.setItem('revit_package_presets', JSON.stringify(defaultPackages));
    return defaultPackages;
  }

  savePackagePresets(presets) {
    localStorage.setItem('revit_package_presets', JSON.stringify(presets));
    return presets;
  }

  addPackagePreset(pkg) {
    const list = this.getPackagePresets();
    const id = pkg.id || ('pkg_' + Date.now().toString(36));
    const newPkg = {
      id: id,
      name: pkg.name || 'Gói Bản Quyền Tùy Chỉnh',
      code_tag: pkg.code_tag || ('PKG-' + Date.now().toString(36).toUpperCase()),
      modules: Array.isArray(pkg.modules) && pkg.modules.length > 0 ? pkg.modules : ['MEP-ALL'],
      badge: pkg.badge || '✨ Gói Mới',
      desc: pkg.desc || ''
    };
    list.push(newPkg);
    this.savePackagePresets(list);
    return newPkg;
  }

  deletePackagePreset(presetId) {
    let list = this.getPackagePresets();
    list = list.filter(p => p.id !== presetId);
    this.savePackagePresets(list);
    return list;
  }

  // =========================================================================
  // TRA CỨU GIẤY PHÉP BẢN QUYỀN THEO TÀI KHOẢN (ID HOẶC EMAIL)
  // =========================================================================
  getLicensesByAccount(account) {
    if (!account) return [];
    const licenses = this.getLicenses() || [];
    const accEmail = (account.email || '').toLowerCase().trim();
    const accId = account.id;

    return licenses.filter(l => {
      const licEmail = (l.user_email || '').toLowerCase().trim();
      const licUid = l.user_id;
      return (accEmail && licEmail === accEmail) || (accId && licUid === accId);
    });
  }

/**
   * TỰ ĐỘNG TẢI LICENSES VAULT & THÔNG TIN THIẾT BỊ / MÁY TÍNH KÍCH HOẠT TỪ GITHUB
   * Đảm bảo mọi lượt kích hoạt từ Revit Add-in và Phần mềm Quản Lý Công Việc đều lập tức hiển thị trên website
   */
  async fetchRemoteLicensesVault() {
    if (this.batchSync && this.batchSync.hasPendingSync()) {
      return this.get('licenses') || [];
    }
    const { owner, repo, token } = this.GITHUB_CONFIG;
    const pathInRepo = 'revit-store-hub/data/licenses_vault.json';
    let vault = null;
    // Chỉ khi đọc được bản real-time từ GitHub API mới được phép XÓA license local không có trên server.
    // Nguồn dự phòng (raw CDN cache ~5 phút, file tĩnh trên host) có thể là bản CŨ → chỉ dùng để hiển thị.
    let vaultIsAuthoritative = false;

    // 1. Admin: đọc toàn bộ vault real-time qua Worker (Worker kiểm tra phiên Admin)
    if (this.isAdminSession()) {
      try {
        const res = await fetch(`${this.GH_PROXY}/contents/${pathInRepo}?ref=main&t=${Date.now()}`, {
          headers: { 'Authorization': `Bearer ${this.authToken()}` },
          cache: 'no-store'
        });
        if (res.ok) {
          const fileData = await res.json();
          vault = this.decodeGitHubContent(fileData);
          vaultIsAuthoritative = Boolean(vault && typeof vault === 'object' && !Array.isArray(vault));
        }
      } catch (e) {
        console.warn('Lỗi tải licenses vault qua Worker:', e.message);
      }
    } else {
      // 2. Khách hàng: chỉ tra đúng các key của mình (vault không còn công khai)
      try {
        const myKeys = Array.from(new Set((this.get('licenses') || [])
          .map(l => l && l.license_key && l.license_key.trim().toUpperCase()).filter(Boolean))).slice(0, 20);
        if (myKeys.length) {
          vault = {};
          for (const k of myKeys) {
            const r = await this.apiPost('/api/v2/license/get', { license_key: k });
            if (r.ok && r.data && r.data.entry) vault[k] = r.data.entry;
          }
        }
      } catch (e) {}
    }

    if (!vault || typeof vault !== 'object') {
      return this.get('licenses') || [];
    }

    localStorage.setItem('revit_licenses_vault', JSON.stringify(vault));

    // 3. Tiến hành chuẩn hóa và đồng bộ các license & thiết bị vào DataStore
    let storedLicenses = this.get('licenses') || [];
    const accounts = this.getAccounts() || [];

    // TẬP HỢP CÁC KEY HỢP LỆ ĐANG CÓ TRÊN SERVER (VAULT)
    const validVaultKeys = new Set(
      Object.keys(vault)
        .filter(k => {
          const v = vault[k];
          return v && typeof v === 'object' && v.status !== 'deleted';
        })
        .map(k => k.trim().toUpperCase())
    );

    // Danh sách key từ các đơn hàng đã thanh toán thành công (Paid orders single source of truth)
    const paidOrders = (this.get('orders') || []).filter(o => o.status === 'paid');
    const orderLicenseKeys = new Set();
    paidOrders.forEach(o => {
      if (Array.isArray(o.licenses)) {
        o.licenses.forEach(l => {
          if (l && l.key) orderLicenseKeys.add(l.key.trim().toUpperCase());
        });
      }
    });

    // BƯỚC QUAN TRỌNG: Lọc bỏ license nếu đã bị Admin chủ động xóa
    // Bảo vệ không bao giờ xóa nhầm các license hợp lệ từ đơn hàng hoặc đang chờ đồng bộ
    storedLicenses = storedLicenses.filter(lic => {
      if (!lic || !lic.license_key) return false;
      const upper = lic.license_key.trim().toUpperCase();
      if (this.batchSync && this.batchSync.isLicenseDeleted(upper)) return false;
      // Nguồn không real-time → KHÔNG xóa gì cả (trước đây đây là nguyên nhân license mới tạo bị biến mất)
      if (!vaultIsAuthoritative) return true;
      // License tạo gần đây nhưng CHƯA TỪNG được máy chủ xác nhận (_vault_synced_at trống) → giữ lại và đẩy lên,
      // không coi là "đã bị xóa ở nơi khác" (vd: tạo khi phiên Admin cũ chưa đăng nhập lại sau khi chuyển sang Worker)
      const createdAt = Date.parse(lic.start_date || lic.created_at || '') || 0;
      if (!lic._vault_synced_at && !validVaultKeys.has(upper) && createdAt >= Date.parse('2026-11-14T00:00:00Z')) return true;
      const isPending = this.batchSync && this.batchSync.pendingLicenseUpdates && this.batchSync.pendingLicenseUpdates.has(upper);
      return validVaultKeys.has(upper) || orderLicenseKeys.has(upper) || isPending;
    });

    // AUTO-HEALING: Nếu có license hợp lệ từ đơn hàng hoặc local chưa có trong vault, tự động bổ sung vào vault
    // Chỉ đẩy ĐÚNG các license còn thiếu (qua hàng đợi), không ghi đè toàn bộ vault bằng bản local.
    const missingLicenses = [];
    storedLicenses.forEach(lic => {
      if (!lic || !lic.license_key) return;
      const upper = lic.license_key.trim().toUpperCase();
      if (this.batchSync && this.batchSync.isLicenseDeleted(upper)) return;
      if (!vault[upper]) {
        if (vaultIsAuthoritative) missingLicenses.push(lic);
        const slots = Number(lic.max_machines || lic.max_accounts || 2);
        vault[upper] = {
          allowed_modules: lic.allowed_modules || ['MEP-ALL'],
          plan_name: lic.plan_name || lic.product_name || 'Gói Bản Quyền DoanSon Hub',
          expiry_date: lic.expiry_date || new Date(Date.now() + 365 * 86400000).toISOString(),
          max_accounts: slots,
          max_machines: slots,
          status: lic.status || 'active',
          registered_accounts: lic.registered_accounts || [],
          activations: lic.activations || [],
          updated_at: new Date().toISOString()
        };
        validVaultKeys.add(upper);
      }
    });
    const vaultSyncedAt = new Date().toISOString();

    for (const [key, vData] of Object.entries(vault)) {
      if (!vData || typeof vData !== 'object') continue;
      const upperKey = key.trim().toUpperCase();

      // Bỏ qua nếu license đã bị xóa hoặc đang nằm trong hàng đợi chờ xóa
      if (this.batchSync && this.batchSync.isLicenseDeleted(upperKey)) {
        continue;
      }

      const regAccounts = Array.isArray(vData.registered_accounts) ? vData.registered_accounts : [];
      const vActivations = Array.isArray(vData.activations) ? vData.activations : [];

      // Gộp các thiết bị kích hoạt từ cả registered_accounts và activations không trùng HWID
      const combinedDevicesMap = new Map();

      regAccounts.forEach(reg => {
        const mId = (reg.machineId || reg.machine_id || reg.hwid || '').trim();
        if (!mId) return;
        const mName = reg.fullName || reg.machine_name || reg.name || reg.username || 'PC-Workstation';
        const uName = reg.username || reg.user || reg.fullName || '';
        combinedDevicesMap.set(mId, {
          machine_id: mId,
          machine_name: mName,
          username: uName,
          app: reg.app || (reg.revit_version ? `Revit ${reg.revit_version}` : 'Revit Add-in'),
          os_info: reg.os_info || 'Windows',
          revit_version: reg.revit_version || '2025',
          ip_address: reg.ip_address || '',
          last_checked_at: reg.lastActive || reg.last_checked_at || reg.registeredAt || new Date().toISOString(),
          registered_at: reg.registeredAt || new Date().toISOString(),
          status: reg.status || 'Active'
        });
      });

      vActivations.forEach(act => {
        const mId = (act.machine_id || act.machineId || '').trim();
        if (!mId) return;
        const prev = combinedDevicesMap.get(mId) || {};
        combinedDevicesMap.set(mId, {
          ...prev,
          machine_id: mId,
          machine_name: act.machine_name || prev.machine_name || 'PC-Workstation',
          username: act.username || prev.username || '',
          app: act.app || prev.app || 'Revit Add-in',
          os_info: act.os_info || prev.os_info || 'Windows 11',
          revit_version: act.revit_version || prev.revit_version || '2025',
          ip_address: act.ip_address || prev.ip_address || '',
          last_checked_at: act.last_checked_at || prev.last_checked_at || new Date().toISOString(),
          registered_at: act.registered_at || prev.registered_at || new Date().toISOString(),
          status: act.status || prev.status || 'Active'
        });
      });

      const normalizedActivations = Array.from(combinedDevicesMap.values());

      // Cập nhật license nếu đã có trong local storage
      const existingIdx = storedLicenses.findIndex(l => 
        (l.license_key && l.license_key.trim().toUpperCase() === upperKey)
      );

      if (existingIdx >= 0) {
        // Nếu có cập nhật đang chờ flush từ Admin trong phiên này thì giữ nguyên thông tin vừa sửa
        const hasPendingAdminUpdate = this.batchSync && this.batchSync.pendingLicenseUpdates && this.batchSync.pendingLicenseUpdates.has(upperKey);

        storedLicenses[existingIdx].activations = normalizedActivations;
        storedLicenses[existingIdx].registered_accounts = regAccounts;
        if (vaultIsAuthoritative) storedLicenses[existingIdx]._vault_synced_at = vaultSyncedAt;
        if (Array.isArray(vData.blocked_machines) && !hasPendingAdminUpdate) {
          storedLicenses[existingIdx].blocked_machines = vData.blocked_machines;
        }
        // Khôi phục thông tin khách hàng từ vault nếu local bị thiếu / là giá trị mặc định
        ['user_id', 'user_name', 'user_email', 'company', 'product_id', 'product_name', 'order_id', 'order_code'].forEach(f => {
          if (vData[f] && !storedLicenses[existingIdx][f]) storedLicenses[existingIdx][f] = vData[f];
        });
        if (!hasPendingAdminUpdate) {
          if (vData.allowed_modules) storedLicenses[existingIdx].allowed_modules = vData.allowed_modules;
          if (vData.plan_name) storedLicenses[existingIdx].plan_name = vData.plan_name;
          if (vData.expiry_date) storedLicenses[existingIdx].expiry_date = vData.expiry_date;
          const vSlots = Number(vData.max_machines || vData.max_accounts);
          if (!isNaN(vSlots) && vSlots > 0) {
            storedLicenses[existingIdx].max_machines = vSlots;
            storedLicenses[existingIdx].max_accounts = vSlots;
          }
          if (vData.status) {
            storedLicenses[existingIdx].status = vData.status;
          }
        }
      } else {
        // Tạo mới license từ Vault
        const firstUser = regAccounts[0];
        let matchedAcc = null;
        if (firstUser && firstUser.username) {
          const uLower = firstUser.username.toLowerCase();
          matchedAcc = accounts.find(a => 
            (a.username && a.username.toLowerCase() === uLower) ||
            (a.email && a.email.toLowerCase().includes(uLower))
          );
        }

        const vSlots = Number(vData.max_machines || vData.max_accounts || 3);
        // Ưu tiên thông tin khách hàng đã lưu trong vault (từ bản vá 2026-11-15), sau đó mới đoán
        storedLicenses.push({
          id: vData.id || ('lic-vault-' + upperKey.replace(/[^A-Z0-9]/g, '-')),
          license_key: upperKey,
          user_id: vData.user_id || (matchedAcc ? matchedAcc.id : (firstUser ? firstUser.username : 'acc-vault')),
          user_name: vData.user_name || (matchedAcc ? matchedAcc.full_name : (firstUser ? (firstUser.fullName || firstUser.username) : 'Khách Hàng DoanSon')),
          user_email: vData.user_email || (matchedAcc ? matchedAcc.email : (firstUser ? `${firstUser.username}@gmail.com` : 'khachhang@doanson.com')),
          company: vData.company || (matchedAcc ? (matchedAcc.company || 'DoanSon BIM') : 'Cá nhân'),
          product_id: vData.product_id || ('tool-vault-' + upperKey.toLowerCase()),
          product_name: vData.product_name || vData.plan_name || 'Gói Bản Quyền DoanSon Hub',
          order_id: vData.order_id,
          order_code: vData.order_code,
          note: vData.note,
          plan_name: vData.plan_name || 'Gói Bản Quyền DoanSon Hub',
          allowed_modules: vData.allowed_modules || ['MEP-ALL'],
          subscription_type: vData.subscription_type || 'yearly',
          max_machines: vSlots,
          max_accounts: vSlots,
          status: vData.status || 'active',
          start_date: vData.start_date || vData.updated_at || new Date().toISOString(),
          expiry_date: vData.expiry_date || new Date(Date.now() + 365 * 86400000).toISOString(),
          download_url: vData.download_url || 'downloads/MEP_Routing_Pro_v2.4.0_Setup.exe',
          version: vData.version || 'v2.4.0',
          blocked_machines: Array.isArray(vData.blocked_machines) ? vData.blocked_machines : [],
          activations: normalizedActivations,
          registered_accounts: regAccounts,
          _vault_synced_at: vaultIsAuthoritative ? vaultSyncedAt : undefined
        });
      }
    }

    this.save('licenses', storedLicenses);

    // Đưa đúng các license còn thiếu vào hàng đợi (có kiểm tra xung đột + thử lại), không ghi trực tiếp song song
    if (missingLicenses.length > 0 && typeof this.queueLicenseUpdate === 'function') {
      missingLicenses.forEach(lic => this.queueLicenseUpdate(lic));
    }

    // Tự động render lại view nếu đang xem bản quyền
    if (window.storeApp && document.getElementById('licenseView') && !document.getElementById('licenseView').classList.contains('hidden')) {
      window.storeApp.renderUserLicenses();
    }
    if (window.adminPanel && document.getElementById('adminView') && !document.getElementById('adminView').classList.contains('hidden')) {
      window.adminPanel.render();
    }

    return storedLicenses;
  }

  /**
   * Gộp danh sách tài khoản/máy đăng ký giữa server (remote) và bản Admin đang sửa (local).
   * - Local là ý định của Admin: tài khoản nào Admin xóa thì xóa.
   * - Tài khoản mới đăng ký SAU lần tải vault gần nhất (MyWork / Revit add-in vừa kích hoạt) được giữ lại,
   *   tránh việc Admin cầm bản cũ ghi đè làm mất các máy vừa kích hoạt.
   */
  mergeRegisteredAccounts(remoteList, localList, syncedAt) {
    const idOf = (a) => String((a && (a.machineId || a.machine_id || a.username)) || '').toLowerCase().trim();
    const remote = Array.isArray(remoteList) ? remoteList : [];
    const local = Array.isArray(localList) ? localList : [];
    const syncedMs = syncedAt ? Date.parse(syncedAt) : NaN;
    const remoteMap = new Map();
    remote.forEach(a => { const id = idOf(a); if (id) remoteMap.set(id, a); });

    const result = [];
    const seen = new Set();
    local.forEach(a => {
      const id = idOf(a);
      if (!id || seen.has(id)) return;
      seen.add(id);
      const r = remoteMap.get(id);
      if (r) {
        const merged = { ...r, ...a };
        const rT = Date.parse(r.lastActive || '') || 0;
        const lT = Date.parse(a.lastActive || '') || 0;
        if (rT > lT) merged.lastActive = r.lastActive;
        result.push(merged);
      } else {
        result.push(a);
      }
    });
    remote.forEach(a => {
      const id = idOf(a);
      if (!id || seen.has(id)) return;
      const regMs = Date.parse(a.registeredAt || a.registered_at || '') || 0;
      // Không biết thời điểm đồng bộ → giữ lại cho an toàn; nếu biết → chỉ giữ máy đăng ký mới hơn
      if (isNaN(syncedMs) || regMs > syncedMs) {
        seen.add(id);
        result.push(a);
      }
    });
    return result;
  }

  /**
   * Dựng 1 bản ghi vault đầy đủ từ license local + bản ghi đang có trên server.
   * Lưu kèm thông tin khách hàng để không phụ thuộc localStorage của trình duyệt Admin.
   */
  buildVaultEntry(existing, lic) {
    existing = existing || {};
    const slots = Number(lic.max_machines || lic.max_accounts || existing.max_machines || existing.max_accounts || 2);
    const localRegs = (lic.registered_accounts !== undefined)
      ? lic.registered_accounts
      : (lic.activations || []).map(a => ({
          username: a.username || lic.user_name || 'user',
          fullName: a.machine_name || 'PC-Workstation',
          machineId: a.machine_id,
          registeredAt: a.registered_at || new Date().toISOString(),
          lastActive: a.last_checked_at || new Date().toISOString(),
          status: a.status || 'Active',
          app: a.app || 'Revit Tools'
        }));

    const entry = {
      ...existing,
      allowed_modules: lic.allowed_modules || existing.allowed_modules || ['MEP-ALL'],
      plan_name: lic.plan_name || lic.product_name || existing.plan_name || 'Gói Bản Quyền DoanSon Hub',
      expiry_date: lic.expiry_date || existing.expiry_date || new Date(Date.now() + 365 * 86400000).toISOString(),
      max_accounts: slots,
      max_machines: slots,
      status: lic.status || existing.status || 'active',
      registered_accounts: this.mergeRegisteredAccounts(existing.registered_accounts, localRegs, lic._vault_synced_at),
      updated_at: new Date().toISOString()
    };
    if (Array.isArray(lic.blocked_machines)) entry.blocked_machines = lic.blocked_machines;

    // Thông tin chủ sở hữu / đơn hàng (trước đây chỉ nằm trong localStorage → mất khi đổi máy, xóa cache)
    const metaFields = ['user_id', 'user_name', 'user_email', 'company', 'product_id', 'product_name',
      'order_id', 'order_code', 'subscription_type', 'start_date', 'note', 'download_url', 'version'];
    metaFields.forEach(f => {
      if (lic[f] !== undefined && lic[f] !== null && lic[f] !== '') entry[f] = lic[f];
    });
    return entry;
  }

  /**
   * ĐỒNG BỘ HÀNG LOẠT (ATOMIC 1 COMMIT) LICENSES VAULT LÊN GITHUB
   * - Chỉ ghi các license được yêu cầu (updatedLicensesList) và xóa các key trong deletedKeysList.
   *   KHÔNG còn ghi đè toàn bộ vault bằng dữ liệu cũ trong localStorage.
   * - Đọc thất bại / giải mã lỗi → DỪNG, không bao giờ ghi đè vault bằng {}.
   * - Xung đột SHA (409/422 do MyWork / Revit add-in ghi cùng lúc) → đọc lại & áp dụng lại, thử tối đa 5 lần.
   */
  async syncLicensesVaultBatchToGitHub(updatedLicensesList = [], deletedKeysList = []) {
    const { owner, repo, token } = this.GITHUB_CONFIG;
    if (!token) return { success: false, message: 'Chưa cấu hình GitHub Token' };

    const pathInRepo = 'revit-store-hub/data/licenses_vault.json';
    const apiUrl = `${this.GH_PROXY}/contents/${pathInRepo}`;
    const norm = (k) => String(k || '').trim().toUpperCase();
    const delSet = new Set((deletedKeysList || []).map(norm).filter(Boolean));
    const updates = (updatedLicensesList || []).filter(l => l && l.license_key && !delSet.has(norm(l.license_key)));

    if (delSet.size === 0 && updates.length === 0) return { success: true, vault: null, noop: true };
    // Chỉ Admin được ghi kho giấy phép (Worker cũng chặn).
    // - Khách hàng đã đăng nhập: bỏ qua (Admin sẽ đưa license của đơn đã thanh toán vào vault khi đối soát).
    // - Chưa có phiên Admin hợp lệ: GIỮ NGUYÊN hàng đợi và báo lỗi — tuyệt đối không bỏ qua lặng lẽ
    //   (trước đây license tạo khi phiên cũ chưa đăng nhập lại đã bị mất theo cách này).
    const curUser = (window.authManager && window.authManager.getCurrentUser()) || null;
    if (curUser && curUser.role !== 'admin') return { success: true, skipped: true };
    if (!this.isAdminSession()) {
      return { success: false, needLogin: true, message: 'Cần đăng nhập lại tài khoản Admin để lưu giấy phép lên máy chủ' };
    }

    const encodeB64 = (str) => {
      const bytes = new TextEncoder().encode(str);
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      return btoa(binary);
    };
    const sleep = (ms) => new Promise(r => setTimeout(r, ms));

    const opDesc = `Batch update (${delSet.size} deleted, ${updates.length} updated)`;
    const MAX_ATTEMPTS = 5;
    let lastError = '';

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      try {
        // 1. Đọc bản mới nhất trên server
        const getRes = await fetch(apiUrl + `?ref=main&t=${Date.now()}`, {
          headers: { 'Authorization': `Bearer ${this.authToken()}` },
          cache: 'no-store'
        });
        let sha = null;
        let vault = {};
        if (getRes.status === 404) {
          vault = {};
        } else if (!getRes.ok) {
          lastError = (getRes.status === 401 || getRes.status === 403)
            ? 'Phiên đăng nhập Admin đã hết hạn — vui lòng đăng xuất và đăng nhập lại để lưu giấy phép'
            : `Không đọc được vault từ máy chủ (HTTP ${getRes.status})`;
          if (getRes.status === 403 || getRes.status === 429 || getRes.status >= 500) {
            await sleep(1500 * attempt);
            continue;
          }
          break;
        } else {
          const fileData = await getRes.json();
          sha = fileData.sha;
          const decoded = this.decodeGitHubContent(fileData);
          if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
            lastError = 'Giải mã vault trên GitHub thất bại — dừng để tránh ghi đè mất dữ liệu';
            break;
          }
          vault = decoded;
        }

        // 2. Áp dụng xóa
        for (const k of delSet) delete vault[k];

        // 3. Áp dụng cập nhật (chỉ license được yêu cầu)
        for (const lic of updates) {
          const key = norm(lic.license_key);
          vault[key] = this.buildVaultEntry(vault[key], lic);
        }

        // 4. Ghi lên GitHub kèm SHA (optimistic lock)
        const jsonStr = JSON.stringify(vault, null, 2);
        const base64Content = encodeB64(jsonStr);
        const putBody = { message: `Admin atomic sync licenses vault: ${opDesc}`, content: base64Content, branch: 'main' };
        if (sha) putBody.sha = sha;

        const putRes = await fetch(apiUrl, {
          method: 'PUT',
          headers: { 'Authorization': `Bearer ${this.authToken()}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(putBody)
        });

        if (putRes.ok) {
          localStorage.setItem('revit_licenses_vault', jsonStr);
          // Đánh dấu thời điểm đồng bộ cho các license vừa ghi
          const syncedAt = new Date().toISOString();
          const stored = this.get('licenses') || [];
          let changed = false;
          stored.forEach(l => {
            if (l && l.license_key && updates.some(u => norm(u.license_key) === norm(l.license_key))) {
              l._vault_synced_at = syncedAt;
              const v = vault[norm(l.license_key)];
              if (v && Array.isArray(v.registered_accounts)) l.registered_accounts = v.registered_accounts;
              changed = true;
            }
          });
          if (changed) this.save('licenses', stored);

          // (Đã bỏ bản sao công khai data/licenses_vault.json — vault chỉ nằm trong repo riêng tư)

          return { success: true, vault };
        }

        lastError = `GitHub từ chối ghi (HTTP ${putRes.status})`;
        if (putRes.status === 409 || putRes.status === 422) {
          // Có chương trình khác vừa ghi → đọc lại và áp dụng lại
          console.warn(`[Vault Sync] Xung đột SHA lần ${attempt}, đang thử lại...`);
          await sleep(400 * attempt + Math.random() * 600);
          continue;
        }
        if (putRes.status === 403 || putRes.status === 429 || putRes.status >= 500) {
          await sleep(1500 * attempt);
          continue;
        }
        break;
      } catch (err) {
        lastError = err.message;
        await sleep(800 * attempt);
      }
    }

    console.error('[Vault Sync] Đồng bộ licenses vault thất bại:', lastError);
    return { success: false, message: lastError || 'Đồng bộ vault thất bại' };
  }

  /**
   * ĐỒNG BỘ LICENSES VAULT LÊN GITHUB VÀ LOCALHOST ĐỂ APP TASK VÀ REVIT ADDIN NHẬN DIỆN
   */
  async syncLicensesVaultToGitHub(updatedLicense = null, deletedLicenseKey = null) {
    const updates = updatedLicense ? [updatedLicense] : [];
    const deletions = deletedLicenseKey ? [deletedLicenseKey] : [];
    return await this.syncLicensesVaultBatchToGitHub(updates, deletions);
  }
}

window.dataStore = new DataStore();
