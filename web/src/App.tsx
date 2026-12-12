import { TunakoApp } from '@tunako/react';
import { BrowserRouter, Route, Routes } from 'react-router';
import { Admin } from './admin';
import { Capture } from './capture';
import { History } from './history';
import { Home } from './home';
import { PageView } from './page';
import { Shell, Workspace } from './shell';
import { Mine, Resolve, Search, SpaceHome } from './spaces';
import { TrashPage } from './trash';

export function App() {
  return (
    // The router lives INSIDE TunakoApp: the kit rewrites the URL after the sign-in callback
    // (`history.replaceState`) before it renders its children, so the router starts on the final URL.
    <TunakoApp>
      <BrowserRouter>
        <Routes>
          <Route element={<Shell />}>
            <Route index element={<Home />} />
            <Route element={<Workspace />}>
              <Route path="s/:spaceId" element={<SpaceHome />} />
              <Route path="p/:pageId" element={<PageView />} />
              <Route path="p/:pageId/history" element={<History />} />
              <Route path="search" element={<Search />} />
            </Route>
            <Route path="mine" element={<Mine />} />
            <Route path="capture" element={<Capture />} />
            <Route path="trash" element={<TrashPage />} />
            <Route path="admin" element={<Admin />} />
            <Route path="r/*" element={<Resolve />} />
          </Route>
        </Routes>
      </BrowserRouter>
    </TunakoApp>
  );
}
