import { useState, useEffect, useRef } from 'react';
import { api } from './api';
import { BrowserRouter, Routes, Route, NavLink, Navigate, useLocation } from 'react-router-dom';
import './App.css';
import { LayoutDashboard, Package, ClipboardList, CalendarCheck, Settings, Menu, Send, Inbox, Shield, Download, LogOut, Key, FlaskConical, Globe } from 'lucide-react';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { CompanyScopeProvider, useCompanyScope } from './contexts/CompanyScopeContext';
import CompanyAdminOnboarding from './components/CompanyAdminOnboarding';
import ChangePasswordModal from './components/ChangePasswordModal';
import ScrollToTopButton from './components/ScrollToTopButton';
import { BrandLogo } from './components/BrandLogo';
import Landing from './pages/Landing';
import Pricing from './pages/Pricing';
import Dashboard from './pages/Dashboard';
import EquipmentList from './pages/EquipmentList';
import EquipmentDetail from './pages/EquipmentDetail';
import SignOuts from './pages/SignOuts';
import CalibrationStatus from './pages/CalibrationStatus';
import EquipmentTypes from './pages/EquipmentTypes';
import RequestEquipment from './pages/RequestEquipment';
import RequestQueue from './pages/RequestQueue';
import Admin from './pages/Admin';
import Platform from './pages/Platform';
import CalibrationDownloads from './pages/CalibrationDownloads';
import EquipmentTested from './pages/EquipmentTested';
import Login from './pages/Login';
import ResetPassword from './pages/ResetPassword';

const navItems = [
  { to: '/dashboard', icon: LayoutDashboard, label: 'Dashboard' },
  { to: '/equipment', icon: Package, label: 'Equipment' },
  { to: '/request', icon: Send, label: 'Request Equipment' },
  { to: '/requests', icon: Inbox, label: 'Request Queue' },
  { to: '/sign-outs', icon: ClipboardList, label: 'Sign-outs' },
  { to: '/calibration', icon: CalendarCheck, label: 'Calibration Status' },
  { to: '/equipment-tested', icon: FlaskConical, label: 'Equipment Tested' },
  { to: '/calibration-downloads', icon: Download, label: 'Download Cal Certs' },
  { to: '/settings', icon: Settings, label: 'Equipment Types' },
  { to: '/admin', icon: Shield, label: 'Admin' },
  { to: '/platform', icon: Globe, label: 'Platform' },
];

function PasswordRecoveryGate() {
  const location = useLocation();
  const { passwordRecovery } = useAuth();
  if (!passwordRecovery || location.pathname === '/reset-password') return null;
  // Keep the token fragment so the auth client can still create the recovery session.
  return <Navigate to={{ pathname: '/reset-password', hash: window.location.hash }} replace />;
}

function ProtectedLayout() {
  const location = useLocation();
  const mainContentRef = useRef<HTMLElement>(null);
  const { profile, loading, signOut, refreshProfile, passwordRecovery } = useAuth();
  const { companyId, companies, setCompanyId } = useCompanyScope();
  const [navOpen, setNavOpen] = useState(false);
  const [onboardingStatus, setOnboardingStatus] = useState<{ needsOnboarding: boolean } | null>(null);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [notifBadge, setNotifBadge] = useState(0);

  useEffect(() => {
    if (profile?.role === 'company_admin') {
      api.admin.getOnboardingStatus()
        .then(setOnboardingStatus)
        .catch(() => setOnboardingStatus({ needsOnboarding: true }));
    } else {
      setOnboardingStatus(null);
    }
  }, [profile?.role]);

  useEffect(() => {
    if (!profile || profile.role === 'user') {
      setNotifBadge(0);
      return;
    }
    const load = () => api.notifications.unreadCount().then((r) => setNotifBadge(r.count)).catch(() => setNotifBadge(0));
    load();
    const t = setInterval(load, 120000);
    return () => clearInterval(t);
  }, [profile, location.pathname, companyId]);

  if (passwordRecovery) {
    return <Navigate to={{ pathname: '/reset-password', hash: window.location.hash }} replace />;
  }

  if (loading) {
    return (
      <div className="app-layout" style={{ alignItems: 'center', justifyContent: 'center' }}>
        <p style={{ color: 'var(--text-muted)' }}>Loading…</p>
      </div>
    );
  }

  if (!profile) {
    return <Navigate to="/login" replace />;
  }

  const showOnboarding = profile.role === 'company_admin' && onboardingStatus?.needsOnboarding;
  if (showOnboarding) {
    return (
      <div className="app-layout" style={{ alignItems: 'stretch', justifyContent: 'flex-start' }}>
        <main ref={mainContentRef} className="main-content" style={{ display: 'flex', flexDirection: 'column' }}>
          <ScrollToTopButton scrollContainerRef={mainContentRef} />
          <CompanyAdminOnboarding
            onComplete={async () => {
              await refreshProfile();
              setOnboardingStatus({ needsOnboarding: false });
            }}
          />
        </main>
      </div>
    );
  }

  const filteredNavItems = (() => {
    if (profile.role === 'super_admin') {
      return navItems.filter((item) => item.to !== '/admin');
    }
    if (profile.role === 'company_admin') {
      return navItems.filter((item) => item.to !== '/platform');
    }
    if (profile.role === 'equipment_manager') {
      return navItems
        .filter((item) => item.to !== '/platform')
        .map((item) => (item.to === '/admin' ? { ...item, label: 'Create User' } : item));
    }
    return navItems.filter((item) => item.to !== '/admin' && item.to !== '/platform');
  })();

  return (
    <div className="app-layout">
        <aside className="sidebar" aria-label="EquipForge">
          <div className="sidebar-header">
            <div className="sidebar-header-brand">
              <BrandLogo variant="sidebar" className="sidebar-brand-logo" />
            </div>
            <button
              type="button"
              className="sidebar-toggle"
              onClick={() => setNavOpen((o) => !o)}
              aria-label="Toggle menu"
            >
              <Menu size={20} />
            </button>
          </div>
          <nav className={`sidebar-nav ${navOpen ? '' : 'collapsed'}`}>
            {profile.role === 'super_admin' && (
              <div className="form-group" style={{ padding: '0.5rem 0.75rem 0.75rem', marginBottom: 0 }}>
                <label style={{ fontSize: '0.75rem', color: 'var(--text-muted)', display: 'block', marginBottom: '0.35rem' }}>
                  Viewing company
                </label>
                <select
                  value={companyId ?? ''}
                  onChange={(e) => setCompanyId(e.target.value ? parseInt(e.target.value, 10) : null)}
                  style={{
                    width: '100%',
                    padding: '0.4rem 0.5rem',
                    borderRadius: 6,
                    border: '1px solid var(--border)',
                    background: 'var(--bg-primary)',
                    color: 'var(--text-primary)',
                    fontSize: '0.85rem',
                  }}
                >
                  <option value="">All companies</option>
                  {companies.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
            )}
            {filteredNavItems.map(({ to, icon: Icon, label }) => (
              <NavLink
                key={to}
                to={to}
                className={({ isActive }) => `nav-item ${isActive ? 'active' : ''}`}
              >
                <Icon size={20} />
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '0.35rem' }}>
                  {label}
                  {to === '/requests' && notifBadge > 0 && (
                    <span
                      style={{
                        fontSize: '0.65rem',
                        fontWeight: 700,
                        background: 'var(--danger)',
                        color: '#fff',
                        borderRadius: 999,
                        padding: '0.1rem 0.4rem',
                        minWidth: '1.1rem',
                        textAlign: 'center',
                        lineHeight: 1.3,
                      }}
                    >
                      {notifBadge > 99 ? '99+' : notifBadge}
                    </span>
                  )}
                </span>
              </NavLink>
            ))}
            <button
              type="button"
              className="nav-item"
              onClick={() => setShowChangePassword(true)}
              style={{ border: 'none', background: 'none', cursor: 'pointer', width: '100%', textAlign: 'left' }}
            >
              <Key size={20} />
              <span>Change password</span>
            </button>
            <button
              type="button"
              className="nav-item"
              onClick={() => signOut()}
              style={{ border: 'none', background: 'none', cursor: 'pointer', width: '100%', textAlign: 'left' }}
            >
              <LogOut size={20} />
              <span>Sign out</span>
            </button>
            <div className="sidebar-footer-email">
              {profile.email}
            </div>
          </nav>
        </aside>
        {showChangePassword && <ChangePasswordModal onClose={() => setShowChangePassword(false)} />}
        <main ref={mainContentRef} className="main-content" key={profile.role === 'super_admin' ? `co-${companyId ?? 'all'}` : 'main'}>
          <ScrollToTopButton scrollContainerRef={mainContentRef} />
          <Routes>
            <Route path="/dashboard" element={<Dashboard />} />
            <Route path="/equipment" element={<EquipmentList />} />
            <Route path="/equipment/:id" element={<EquipmentDetail />} />
            <Route path="/request" element={<RequestEquipment />} />
            <Route path="/requests" element={<RequestQueue />} />
            <Route path="/sign-outs" element={<SignOuts />} />
            <Route path="/calibration" element={<CalibrationStatus />} />
            <Route path="/equipment-tested" element={<EquipmentTested />} />
            <Route path="/calibration-downloads" element={<CalibrationDownloads />} />
            <Route path="/settings" element={<EquipmentTypes />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/platform" element={<Platform />} />
          </Routes>
        </main>
      </div>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <CompanyScopeProvider>
          <PasswordRecoveryGate />
          <Routes>
            <Route path="/" element={<Landing />} />
            <Route path="/login" element={<Login />} />
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/pricing" element={<Pricing />} />
            <Route path="*" element={<ProtectedLayout />} />
          </Routes>
        </CompanyScopeProvider>
      </AuthProvider>
    </BrowserRouter>
  );
}
