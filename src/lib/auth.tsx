import { createContext, useContext, useEffect, useState, ReactNode } from 'react';
import { User, Session } from '@supabase/supabase-js';
import { supabase, supabaseUrl } from './supabase';

export interface UserProfile {
  id: string;
  full_name: string;
  role: 'admin' | 'technician' | 'comercial';
  assigned_day_index: number | null;
  phone: string;
  active: boolean;
}

interface AuthContextValue {
  user: User | null;
  profile: UserProfile | null;
  session: Session | null;
  loading: boolean;
  authError: string | null;
  signIn: (email: string, password: string) => Promise<string | null>;
  signUp: (email: string, password: string, fullName: string) => Promise<string | null>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);

  useEffect(() => {
    if (supabaseUrl === 'https://placeholder.supabase.co') {
      setLoading(false);
      return;
    }

    supabase.auth.getSession().then(({ data: { session }, error }) => {
      if (error) {
        console.error('Error fetching session:', error);
      }
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) fetchProfile(session.user.id);
      else setLoading(false);
    }).catch(err => {
      console.error('Fetch error:', err);
      setLoading(false);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setSession(session);
      setUser(session?.user ?? null);
      if (session?.user) fetchProfile(session.user.id);
      else { setProfile(null); setLoading(false); }
    });

    return () => subscription.unsubscribe();
  }, []);

  async function fetchProfile(userId: string) {
    const { data } = await supabase.from('user_profiles').select('*').eq('id', userId).maybeSingle();
    const loaded = data as UserProfile | null;
    if (loaded && loaded.active === false) {
      await supabase.auth.signOut();
      setSession(null);
      setUser(null);
      setProfile(null);
      setAuthError('Conta inativa. Acesso bloqueado pelo administrador.');
      setLoading(false);
      return;
    }
    setAuthError(null);
    setProfile(loaded);
    setLoading(false);
  }

  async function signIn(email: string, password: string): Promise<string | null> {
    setAuthError(null);
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) return error.message;
    if (data.user) {
      const { data: prof } = await supabase
        .from('user_profiles')
        .select('active')
        .eq('id', data.user.id)
        .maybeSingle();
      if (prof && prof.active === false) {
        await supabase.auth.signOut();
        const msg = 'Conta inativa. Acesso bloqueado pelo administrador.';
        setAuthError(msg);
        return msg;
      }
    }
    return null;
  }

  async function signUp(_email: string, _password: string, _fullName: string): Promise<string | null> {
    // P0 Item 19 (Decisão 7): auto-cadastro bloqueado — criação de usuários exclusiva do Admin.
    void _email;
    void _password;
    void _fullName;
    return 'Cadastro público desabilitado. Solicite a criação da sua conta ao administrador.';
  }

  async function signOut() {
    setAuthError(null);
    await supabase.auth.signOut();
  }

  return (
    <AuthContext.Provider value={{ user, profile, session, loading, authError, signIn, signUp, signOut }}>
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}
