// Entry for the static SPA used by the desktop app (opened from tauri://localhost).
// Hash history keeps client-side routing working without a server that rewrites paths.
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { RouterProvider, createRouter, createHashHistory } from '@tanstack/react-router'
import { routeTree } from './routeTree.spa.gen'
import { NotFound } from './routes/__root'
import './styles.css'

const router = createRouter({ routeTree, history: createHashHistory(), scrollRestoration: true, defaultNotFoundComponent: NotFound })

createRoot(document.getElementById('root')!).render(<StrictMode><RouterProvider router={router} /></StrictMode>)
