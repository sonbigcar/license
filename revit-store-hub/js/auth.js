/**
 * ==============================================================================
 * REVIT BIM STORE - USER AUTH & ACCOUNT MANAGEMENT SERVICE
 * ==============================================================================
 */

class AuthManager {
  constructor() {
    this.STORAGE_KEY = 'revit_hub_current_user';
    this.currentUser = this.loadUser();
    this.subscribers = [];
  }

  loadUser() {
    try {
      const user = localStorage.getItem(this.STORAGE_KEY);
      if (user && !this.hasValidSession()) {
        // Phiên cũ (trước khi chuyển sang máy chủ Worker) hoặc phiên đã hết hạn → bắt đăng nhập lại.
        // Dữ liệu trong trình duyệt (license, hàng đợi đồng bộ) vẫn được giữ nguyên.
        localStorage.removeItem(this.STORAGE_KEY);
        localStorage.removeItem('revit_hub_session_token');
        return null;
      }
      if (user) {
        const parsed = JSON.parse(user);
        if (parsed && window.dataStore && typeof window.dataStore.getAccounts === 'function') {
          const accounts = window.dataStore.getAccounts() || [];
          const exists = accounts.some(a => a.id === parsed.id || (a.email && parsed.email && a.email.toLowerCase() === parsed.email.toLowerCase()));
          if (!exists) {
            accounts.push(parsed);
            window.dataStore.save('accounts', accounts);
          }
        }
        return parsed;
      }
    } catch (e) {
      console.error('Error reading auth user', e);
    }

    // Mặc định ban đầu chưa đăng nhập để hiển thị nút Đăng Nhập / Đăng Ký trên cùng
    return null;
  }

  saveUser(user) {
    this.currentUser = user;
    if (user) {
      // Không bao giờ giữ mật khẩu trong trình duyệt
      const { password, password_hash, ...safeUser } = user;
      this.currentUser = safeUser;
      localStorage.setItem(this.STORAGE_KEY, JSON.stringify(safeUser));
      if (safeUser.role === 'admin') {
        // Tài khoản admin không lưu lên danh sách tài khoản khách hàng
        const accounts = window.dataStore.getAccounts() || [];
        const idx = accounts.findIndex(a => a.id === safeUser.id);
        if (idx >= 0) accounts[idx] = { ...accounts[idx], ...safeUser }; else accounts.unshift(safeUser);
        window.dataStore.save('accounts', accounts);
      } else {
        window.dataStore.saveAccount(safeUser);
      }
    } else {
      localStorage.removeItem(this.STORAGE_KEY);
    }
    this.notifySubscribers();
  }

  /** Phiên do máy chủ cấp còn hạn không (đọc thời hạn trong token, chữ ký vẫn do máy chủ kiểm tra) */
  hasValidSession() {
    try {
      const tok = localStorage.getItem('revit_hub_session_token') || '';
      const body = tok.split('.')[0];
      if (!body) return false;
      const b64 = body.replace(/-/g, '+').replace(/_/g, '/');
      const payload = JSON.parse(atob(b64 + '==='.slice((b64.length + 3) % 4)));
      return Boolean(payload.exp && payload.exp > Date.now() / 1000 + 60);
    } catch (e) {
      return false;
    }
  }

  getCurrentUser() {
    return this.currentUser;
  }

  isLoggedIn() {
    return !!this.currentUser;
  }

  isAdmin() {
    return this.currentUser && this.currentUser.role === 'admin';
  }

  /**
   * Đăng nhập: mật khẩu được kiểm tra trên máy chủ (Cloudflare Worker), không còn kiểm tra trong trình duyệt.
   * Worker trả về phiên đăng nhập (token) dùng cho mọi thao tác đọc/ghi dữ liệu.
   */
  async login(identifier, password = '') {
    const input = (identifier || '').trim().toLowerCase();
    const pass = (password || '').trim();

    if (!input) {
      throw new Error('Vui lòng nhập Email hoặc Tên đăng nhập.');
    }
    if (!pass) {
      throw new Error('Vui lòng nhập Mật khẩu.');
    }

    let r;
    try {
      r = await window.dataStore.apiPost('/api/v2/auth/login', { identifier: input, password: pass });
    } catch (e) {
      throw new Error('Không kết nối được máy chủ xác thực. Vui lòng kiểm tra mạng và thử lại.');
    }
    if (!r.ok || !r.data || !r.data.token) {
      throw new Error((r.data && (r.data.message || r.data.error)) || 'Đăng nhập thất bại. Vui lòng thử lại.');
    }

    localStorage.setItem('revit_hub_session_token', r.data.token);
    const account = r.data.account;
    this.saveUser(account);

    // Tải lại dữ liệu theo quyền mới (Admin: toàn bộ; Khách: dữ liệu của mình)
    try {
      window.dataStore.fetchRemoteOrders && window.dataStore.fetchRemoteOrders();
      window.dataStore.fetchRemoteAccounts && window.dataStore.fetchRemoteAccounts();
      // Đẩy các thay đổi đang chờ trước, rồi mới tải lại kho giấy phép (để license chưa lưu được đẩy lên máy chủ)
      Promise.resolve(window.dataStore.flushBatchNow ? window.dataStore.flushBatchNow() : null)
        .catch(() => {})
        .then(() => window.dataStore.fetchRemoteLicensesVault && window.dataStore.fetchRemoteLicensesVault())
        .then(() => (window.dataStore.hasPendingSync && window.dataStore.hasPendingSync()) ? window.dataStore.flushBatchNow() : null)
        .catch(() => {});
    } catch (e) {}
    return this.currentUser;
  }

  /**
   * Đăng ký tài khoản mới (bắt buộc có mật khẩu). Máy chủ sẽ băm mật khẩu trước khi lưu.
   */
  async register(fullName, email, password, phone = '', company = '', role = 'customer') {
    const cleanName = (fullName || '').trim();
    const cleanEmail = (email || '').trim().toLowerCase();
    const cleanPass = (password || '').trim();

    if (!cleanName) {
      throw new Error('Vui lòng nhập Họ và Tên đầy đủ.');
    }
    if (!cleanEmail || !cleanEmail.includes('@')) {
      throw new Error('Vui lòng nhập địa chỉ Email hợp lệ.');
    }
    if (!cleanPass || cleanPass.length < 6) {
      throw new Error('Mật khẩu phải có độ dài tối thiểu từ 6 ký tự trở lên.');
    }

    const usernameCandidate = cleanEmail.split('@')[0];
    const newAccount = {
      id: 'acc-' + Date.now().toString(16),
      email: cleanEmail,
      username: usernameCandidate,
      password: cleanPass,
      full_name: cleanName,
      phone: (phone || '').trim(),
      company: (company || '').trim() || 'Cá nhân',
      role: 'customer', // Máy chủ luôn ép quyền khách hàng khi tự đăng ký
      status: 'active',
      created_at: new Date().toISOString()
    };

    // Ghi trực tiếp (không qua hàng đợi) để đăng nhập được ngay
    const res = await window.dataStore.syncAccountToGitHub(newAccount);
    if (!res || !res.success) {
      throw new Error((res && res.message) || 'Email hoặc tên đăng nhập đã được đăng ký, hoặc máy chủ đang bận. Vui lòng thử lại!');
    }
    return await this.login(cleanEmail, cleanPass);
  }

  logout() {
    try { localStorage.removeItem('revit_hub_session_token'); } catch (e) {}
    this.saveUser(null);
  }

  subscribe(callback) {
    this.subscribers.push(callback);
    callback(this.currentUser);
  }

  notifySubscribers() {
    this.subscribers.forEach(cb => cb(this.currentUser));
  }
}

window.authManager = new AuthManager();
