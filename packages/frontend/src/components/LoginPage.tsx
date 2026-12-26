import React from 'react';
import useAuth from '../hooks/useAuth';
import { useSnackbar } from './snackbarContext';
import TextField from '@mui/material/TextField';
import Button from '@mui/material/Button';
import Box from '@mui/material/Box';
import Typography from '@mui/material/Typography';
import CircularProgress from '@mui/material/CircularProgress';
import Layout from './Layout';
import Turnstile from './Turnstile';
import { useNavigate } from 'react-router-dom';

// Kept in sessionStorage so a reload (e.g. after checking mail) doesn't lose it.
const CHALLENGE_KEY = 'otpChallengeId';
const EMAIL_KEY = 'otpEmail';

export default function LoginPage() {
  const [authEmail, setAuthEmail] = React.useState(
    () => sessionStorage.getItem(EMAIL_KEY) ?? ''
  );
  // A code only works for the address it went to, so lock the field once sent.
  const [codeSent, setCodeSent] = React.useState(
    () => !!sessionStorage.getItem(CHALLENGE_KEY)
  );
  const [otpCode, setOtpCode] = React.useState('');
  const [requestingOtp, setRequestingOtp] = React.useState(false);
  const [verifyingOtp, setVerifyingOtp] = React.useState(false);
  const siteKey = import.meta.env.VITE_TURNSTILE_SITE_KEY;
  const [turnstileToken, setTurnstileToken] = React.useState('');
  const [turnstileRound, setTurnstileRound] = React.useState(0);

  const {
    subject,
    requestOtp: authRequestOtp,
    verifyOtp: authVerifyOtp,
  } = useAuth();
  const showSnackbar = useSnackbar();
  const navigate = useNavigate();

  // Nothing to do here when already signed in.
  React.useEffect(() => {
    if (subject) navigate('/', { replace: true });
  }, [subject, navigate]);

  const requestOtp = async () => {
    try {
      setRequestingOtp(true);
      const res = await authRequestOtp({
        email: authEmail,
        ...(siteKey && { turnstileToken }),
      });
      setRequestingOtp(false);
      if (!res.ok) {
        const txt = await res.text();
        showSnackbar?.(`Request failed: ${res.status} ${txt}`, 'error');
        return;
      }
      const { challengeId } = await res.json();
      sessionStorage.setItem(CHALLENGE_KEY, challengeId);
      sessionStorage.setItem(EMAIL_KEY, authEmail);
      setCodeSent(true);
      showSnackbar?.('OTP requested — check your email', 'success');
    } catch (e) {
      console.error('requestOtp error', e);
      setRequestingOtp(false);
      showSnackbar?.('Network error', 'error');
    } finally {
      // A token works once, so get a new one whatever happened.
      setTurnstileToken('');
      setTurnstileRound((n) => n + 1);
    }
  };

  const changeEmail = () => {
    sessionStorage.removeItem(CHALLENGE_KEY);
    sessionStorage.removeItem(EMAIL_KEY);
    setCodeSent(false);
    setAuthEmail('');
    setOtpCode('');
  };

  const verifyOtp = async () => {
    const challengeId = sessionStorage.getItem(CHALLENGE_KEY);
    if (!challengeId) {
      showSnackbar?.('Request a code first', 'error');
      return;
    }
    try {
      setVerifyingOtp(true);
      const result = await authVerifyOtp({
        challengeId,
        code: otpCode.trim(),
      });
      setVerifyingOtp(false);
      if (!result.ok) {
        const txt = await result.res.text();
        showSnackbar?.(`Verify failed: ${result.res.status} ${txt}`, 'error');
        return;
      }
      sessionStorage.removeItem(CHALLENGE_KEY);
      sessionStorage.removeItem(EMAIL_KEY);
      showSnackbar?.('Verified — redirecting...', 'success');
      setAuthEmail('');
      setOtpCode('');
      navigate('/');
    } catch (e) {
      console.error('verifyOtp error', e);
      setVerifyingOtp(false);
      showSnackbar?.('Network error', 'error');
    }
  };

  return (
    <Layout>
      <Box sx={{ maxWidth: 600 }}>
        <Typography variant="h4" sx={{ mb: 2 }}>
          Login to Shouldntve
        </Typography>
        <Box sx={{ mb: 2 }}>
          <Typography variant="subtitle1">By Email</Typography>
          <TextField
            fullWidth
            type="email"
            placeholder="you@example.com"
            value={authEmail}
            onChange={(e) => setAuthEmail(e.target.value)}
            disabled={codeSent}
            sx={{ mb: 1 }}
          />
          {codeSent && (
            <Box sx={{ mb: 1 }}>
              <Button size="small" onClick={changeEmail}>
                Use a different email
              </Button>
            </Box>
          )}
          {siteKey && (
            <Turnstile
              key={turnstileRound}
              siteKey={siteKey}
              onToken={setTurnstileToken}
            />
          )}
          <Button
            variant="outlined"
            onClick={() => void requestOtp()}
            disabled={requestingOtp || (!!siteKey && !turnstileToken)}
          >
            {requestingOtp ? (
              <>
                <CircularProgress size={16} sx={{ mr: 1 }} /> Requesting...
              </>
            ) : (
              'Request OTP via Email'
            )}
          </Button>
        </Box>

        <Box sx={{ mb: 2, display: 'flex', gap: 1, alignItems: 'center' }}>
          <TextField
            placeholder="123456"
            value={otpCode}
            onChange={(e) => setOtpCode(e.target.value)}
          />
          <Button
            variant="contained"
            onClick={() => void verifyOtp()}
            disabled={!!verifyingOtp}
          >
            {verifyingOtp ? (
              <>
                <CircularProgress size={16} sx={{ mr: 1 }} /> Verifying...
              </>
            ) : (
              'Verify OTP'
            )}
          </Button>
        </Box>

        <Box />
      </Box>
    </Layout>
  );
}
