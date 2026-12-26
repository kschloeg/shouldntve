import { Routes, Route } from 'react-router-dom';
import LoginPage from './components/LoginPage';
import HomePage from './components/HomePage';
import MainPage from './components/MainPage';
import PolymarketPage from './components/PolymarketPage';
import PsychicPage from './components/PsychicPage';
import PsychicEditPage from './components/PsychicEditPage';
import SupportPage from './components/SupportPage';
import SnackbarProvider from './components/SnackbarProvider';
import ProtectedRoute from './components/ProtectedRoute';

function App() {
  return (
    <SnackbarProvider>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/support" element={<SupportPage />} />
        <Route path="/" element={<HomePage />} />
        <Route
          path="/users"
          element={
            <ProtectedRoute>
              <MainPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/polymarket"
          element={
            <ProtectedRoute minRole="member">
              <PolymarketPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/psychic"
          element={
            <ProtectedRoute minRole="member">
              <PsychicPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/psychic/:predictionId"
          element={
            <ProtectedRoute minRole="member">
              <PsychicPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/psychic/:predictionId/edit"
          element={
            <ProtectedRoute minRole="member">
              <PsychicEditPage />
            </ProtectedRoute>
          }
        />
      </Routes>
    </SnackbarProvider>
  );
}

export default App;
