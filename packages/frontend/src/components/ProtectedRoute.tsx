import { Navigate } from 'react-router-dom';
import { CircularProgress, Box } from '@mui/material';
import useAuth from '../hooks/useAuth';
import Layout from './Layout';
import { Role, atLeast } from '../utils/roles';

interface ProtectedRouteProps {
  children: React.ReactNode;
  minRole?: Role;
}

export default function ProtectedRoute({
  children,
  minRole = 'guest',
}: ProtectedRouteProps) {
  const { subject, role, initializing } = useAuth();

  if (initializing) {
    return (
      <Box
        display="flex"
        justifyContent="center"
        alignItems="center"
        minHeight="100vh"
      >
        <CircularProgress />
      </Box>
    );
  }

  if (!subject) {
    return <Navigate to="/login" replace />;
  }

  if (!atLeast(role, minRole)) {
    return (
      <Layout>
        <p>
          {role === 'blocked'
            ? 'This account has been blocked.'
            : "You don't have access to this page yet. Ask an admin."}
        </p>
      </Layout>
    );
  }

  return <>{children}</>;
}
