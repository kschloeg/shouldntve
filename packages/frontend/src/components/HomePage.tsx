import { Link } from 'react-router-dom';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import Layout from './Layout';
import useAuth from '../hooks/useAuth';

export default function HomePage() {
  const { subject, initializing } = useAuth();

  return (
    <Layout>
      <Box sx={{ maxWidth: 600 }}>
        <Typography variant="h4" sx={{ mb: 2 }}>
          Welcome to Shouldntve
        </Typography>
        {!initializing && !subject && (
          <Button component={Link} to="/login" variant="contained">
            Log in
          </Button>
        )}
        {subject && (
          <Typography>You're signed in. Use the menu to get around.</Typography>
        )}
      </Box>
    </Layout>
  );
}
