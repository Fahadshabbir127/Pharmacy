import { PRODUCT_NAME } from '../lib/branding';
import React, { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { User } from '../types';
import { Shield, KeyRound, User as UserIcon, RefreshCw, Eye, EyeOff } from 'lucide-react';

interface LoginModalProps {
  onLoginSuccess: (user: User) => void;
}

export const LoginModal: React.FC<LoginModalProps> = ({ onLoginSuccess }) => {
  const [storeName, setStoreName] = useState<string | null>(null);
  useEffect(() => {
    fetch('/api/setup/status').then((r) => r.json()).then((s) => setStoreName(s?.storeName || null)).catch(() => {});
  }, []);
  // Password Login state
  const [username, setUsername] = useState<string>('');
  const [password, setPassword] = useState<string>('');
  const [showPassword, setShowPassword] = useState<boolean>(false);

  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const handlePasswordLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      setLoading(true);
      const res = await api.login(username, password);
      onLoginSuccess(res.user);
    } catch (err: any) {
      setError(err.message || 'Invalid username or password');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-slate-950/90 backdrop-blur-sm flex items-center justify-center p-4 z-50">
      <div className="bg-slate-900 border border-slate-800 rounded-3xl max-w-md w-full p-6 sm:p-8 shadow-2xl animate-fade-in relative overflow-hidden">
        
        {/* Decor */}
        <div className="absolute -top-24 -right-24 w-48 h-48 bg-emerald-600/20 rounded-full blur-3xl pointer-events-none"></div>
        <div className="absolute -bottom-24 -left-24 w-48 h-48 bg-teal-600/20 rounded-full blur-3xl pointer-events-none"></div>

        <div className="text-center space-y-3 mb-6 relative z-10">
          <div className="mx-auto w-14 h-14 bg-white rounded-2xl flex items-center justify-center shadow-lg overflow-hidden">
            <img src="/brainpharmx-logo.png" alt="BrainPharmX logo" className="w-full h-full object-contain" />
          </div>
          <div>
            <h2 className="text-2xl font-black text-white tracking-tight">{storeName || PRODUCT_NAME}</h2>
            <p className="text-emerald-400 font-medium text-xs mt-0.5 tracking-wide">{storeName ? PRODUCT_NAME : 'Pharmacy management'}</p>
          </div>
        </div>

        {error && (
          <div className="mb-4 p-3 bg-rose-950/50 border border-rose-900/50 text-rose-300 text-xs rounded-xl text-center font-medium">
            {error}
          </div>
        )}

          <form onSubmit={handlePasswordLogin} className="space-y-4 relative z-10">
            <div>
              <label className="block text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">Username / Email</label>
              <div className="relative">
                <UserIcon className="w-4 h-4 text-slate-500 absolute left-3.5 top-3" />
                <input
                  type="text"
                  required
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  placeholder="Enter username or email"
                  className="w-full pl-10 pr-4 py-2.5 bg-slate-950 text-white placeholder-slate-600 text-xs rounded-xl border border-slate-800 focus:outline-none focus:border-emerald-500 transition-all"
                />
              </div>
            </div>
            <div>
              <label className="block text-[11px] font-bold text-slate-400 uppercase tracking-wider mb-1.5">Password</label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-slate-500 absolute left-3.5 top-3" />
                <input
                  type={showPassword ? "text" : "password"}
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="••••••••"
                  className="w-full pl-10 pr-10 py-2.5 bg-slate-950 text-white placeholder-slate-600 text-xs rounded-xl border border-slate-800 focus:outline-none focus:border-emerald-500 transition-all font-mono"
                />
                <button 
                  type="button" 
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-2.5 text-slate-500 hover:text-emerald-400 focus:outline-none"
                >
                  {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold py-3 rounded-xl text-xs flex items-center justify-center space-x-2 transition-all shadow-lg shadow-emerald-900/20 mt-6"
            >
              {loading ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Shield className="w-4 h-4" />}
              <span>Secure System Login</span>
            </button>
          </form>
        
        <div className="mt-6 text-center text-[10px] text-slate-500 font-medium">
          Protected by AES-256 Multi-Tenant Security
        </div>
      </div>
    </div>
  );
};
