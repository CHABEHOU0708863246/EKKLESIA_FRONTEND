// src/app/features/dashboard/services/service-list/service-list.component.ts

import { Component, OnDestroy, OnInit, signal, computed, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { Subject, debounceTime, distinctUntilChanged, takeUntil } from 'rxjs';
import {
  ServiceStatus,
  ServiceStatusLabels,
  ServiceUtils,
  ServiceStatusColors,
  ServiceFilter,
  DEFAULT_SERVICE_FILTER,
  ServiceAttendance
} from '../../../../../core/models/Events/service.model';
import { User } from '../../../../../core/models/Users/user.model';
import { Users, pastorToUser } from '../../../../../core/services/Users/users';
import { Service } from '../../../../../core/services/Worship/service';
import { DomSanitizer, SafeUrl } from '@angular/platform-browser';
import { AuthImageDirective } from '../../../../../core/directives/auth-image.directive';
import { MobileFilterSheet } from '../../../../../core/components/mobile-filter-sheet/mobile-filter-sheet';

const STATUS_OPTIONS = Object.values(ServiceStatus).map((value) => ({
  value,
  label: ServiceStatusLabels[value],
}));

@Component({
  selector: 'app-service-list',
  standalone: true,
  imports: [CommonModule, RouterModule, ReactiveFormsModule, AuthImageDirective, MobileFilterSheet],
  templateUrl: './service-list.html',
  styleUrls: ['./service-list.scss'],
})
export class ServiceList implements OnInit, OnDestroy {
  private destroy$ = new Subject<void>();

  private sanitizer = inject(DomSanitizer);

photoUrl: SafeUrl | null = null;

  // Services
  private serviceService = inject(Service);
  public userService = inject(Users);
  private router = inject(Router);

  // ── État ──
  services = signal<any[]>([]);
  loading = signal(false);
  error = signal<string | null>(null);
  totalCount = signal(0);
  currentPage = signal(1);
  pageSize = signal(20);
  totalPages = signal(1);

  // ── Filtres ──
  searchControl = new FormControl('');
  statusControl = new FormControl('');
  preacherControl = new FormControl('');
  /** Filtre par date (jour local, format AAAA-MM-JJ). */
  dateFromControl = new FormControl('');
  dateToControl = new FormControl('');
  /** Raccourci de période actif (pour surligner le bouton). */
  activePeriod = signal<'' | 'today' | 'week' | 'month'>('');

  // ── Liste des prédicateurs (pour le filtre) ──
  preachers = signal<User[]>([]);
  loadingPreachers = signal(false);

  // ── Statistiques ──
  /** Totaux renvoyés par le serveur sur TOUTES les pages (filtres appliqués). */
  serverSummary = signal<any | null>(null);

  stats = computed(() => {
    const summary = this.serverSummary();
    if (summary && summary.total > 0) return summary;
    // Repli (ancien serveur sans totaux) : calcul sur la page affichée.
    const services = this.services();
    if (!services.length) return null;
    return ServiceUtils.getServiceStats(services);
  });

  // ── Pagination ──
  pageRangeLabel = computed(() => {
    const total = this.totalCount();
    const page = this.currentPage();
    const size = this.pageSize();
    if (total === 0) return '0 résultat';
    const start = (page - 1) * size + 1;
    const end = Math.min(page * size, total);
    return `${start}–${end} sur ${total}`;
  });

  // ── Statuts ──
  readonly statusOptions = STATUS_OPTIONS;
  readonly ServiceStatus = ServiceStatus;
  readonly ServiceStatusLabels = ServiceStatusLabels;
  readonly ServiceStatusColors = ServiceStatusColors;

  // ── Suppression ──
  deleteDialogVisible = signal(false);
  serviceToDelete = signal<any | null>(null);
  deleting = signal(false);

  // ── Méthodes d'affichage ──
  getStatusLabel = ServiceUtils.getStatusLabel;
  getStatusColor = ServiceUtils.getStatusColor;
  getFormattedDate = ServiceUtils.getFormattedDate;

  /**
   * ✅ Retourne le total avec enfants
   */
  getTotalWithChildren(attendance: ServiceAttendance): number {
    return ServiceUtils.getTotalWithChildren(attendance);
  }

  /**
   * ✅ Retourne le total sans enfants
   */
  getTotalWithoutChildren(attendance: ServiceAttendance): number {
    return ServiceUtils.getTotalWithoutChildren(attendance);
  }

  constructor() {}

  ngOnInit(): void {
    this.loadPreachers();
    this.loadServices();

    this.searchControl.valueChanges
      .pipe(debounceTime(350), distinctUntilChanged(), takeUntil(this.destroy$))
      .subscribe(() => {
        this.currentPage.set(1);
        this.loadServices();
      });

    this.statusControl.valueChanges
      .pipe(distinctUntilChanged(), takeUntil(this.destroy$))
      .subscribe(() => {
        this.currentPage.set(1);
        this.loadServices();
      });

    this.preacherControl.valueChanges
      .pipe(distinctUntilChanged(), takeUntil(this.destroy$))
      .subscribe(() => {
        this.currentPage.set(1);
        this.loadServices();
      });

    for (const ctrl of [this.dateFromControl, this.dateToControl]) {
      ctrl.valueChanges
        .pipe(debounceTime(150), distinctUntilChanged(), takeUntil(this.destroy$))
        .subscribe(() => {
          this.activePeriod.set('');
          this.currentPage.set(1);
          this.loadServices();
        });
    }
  }

  // ──────────────────────────────────────────────────────────────
  // FILTRE PAR DATE
  // ──────────────────────────────────────────────────────────────

  /** Raccourcis simples : aujourd'hui, cette semaine, ce mois. */
  setPeriod(period: 'today' | 'week' | 'month'): void {
    const now = new Date();
    let from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let to = new Date(from);
    if (period === 'week') {
      const day = (from.getDay() + 6) % 7; // lundi = 0
      from = new Date(from.getFullYear(), from.getMonth(), from.getDate() - day);
      to = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 6);
    } else if (period === 'month') {
      from = new Date(now.getFullYear(), now.getMonth(), 1);
      to = new Date(now.getFullYear(), now.getMonth() + 1, 0);
    }
    this.dateFromControl.setValue(this.toInputDate(from), { emitEvent: false });
    this.dateToControl.setValue(this.toInputDate(to), { emitEvent: false });
    this.activePeriod.set(period);
    this.currentPage.set(1);
    this.loadServices();
  }

  clearDates(): void {
    this.dateFromControl.setValue('', { emitEvent: false });
    this.dateToControl.setValue('', { emitEvent: false });
    this.activePeriod.set('');
    this.currentPage.set(1);
    this.loadServices();
  }

  private toInputDate(d: Date): string {
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** Début (00:00) ou fin (23:59:59) du jour LOCAL, en ISO pour l'API. */
  private dayBoundIso(value: string | null, end: boolean): string | undefined {
    if (!value) return undefined;
    const [y, m, d] = value.split('-').map(Number);
    if (!y || !m || !d) return undefined;
    const date = end ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
    return date.toISOString();
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  // ──────────────────────────────────────────────────────────────
  // CHARGEMENT DES DONNÉES
  // ──────────────────────────────────────────────────────────────

  private loadPreachers(): void {
    this.loadingPreachers.set(true);
    // Endpoint dédié, accessible aux non-administrateurs (pasteur de site…).
    this.userService
      .getPastors('', 1, 500)
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (response) => {
          this.preachers.set((response?.data?.items ?? []).map(pastorToUser));
          this.loadingPreachers.set(false);
        },
        error: () => {
          this.preachers.set([]);
          this.loadingPreachers.set(false);
        },
      });
  }

  private loadServices(): void {
    this.loading.set(true);
    this.error.set(null);

    const filter: ServiceFilter = {
      ...DEFAULT_SERVICE_FILTER,
      page: this.currentPage(),
      pageSize: this.pageSize(),
      title: this.searchControl.value || undefined,
      status: this.statusControl.value as ServiceStatus || undefined,
      preacherId: this.preacherControl.value || undefined,
      dateFrom: this.dayBoundIso(this.dateFromControl.value, false),
      dateTo: this.dayBoundIso(this.dateToControl.value, true),
    };

    this.serviceService
      .getAll(filter)
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (response: any) => {
          let data: any;
          let success = true;
          let message = '';

          if (response && typeof response === 'object') {
            if ('success' in response && 'data' in response) {
              success = response.success;
              message = response.message || '';
              data = response.data;
            } else if ('items' in response && 'totalCount' in response) {
              data = response;
            } else {
              data = null;
              success = false;
              message = 'Structure de réponse inconnue.';
            }
          }

          if (success && data && data.items) {
            this.services.set(data.items);
            this.serverSummary.set(data.summary ?? null);
            this.totalCount.set(data.totalCount || 0);
            this.currentPage.set(data.currentPage || 1);
            this.totalPages.set(data.totalPages || 1);
            this.error.set(null);
          } else {
            this.services.set([]);
            this.serverSummary.set(null);
            this.totalCount.set(0);
            this.error.set(message || 'Impossible de charger les cultes.');
          }
          this.loading.set(false);
        },
        error: (err) => {
          console.error('❌ Erreur chargement cultes:', err);
          this.services.set([]);
          this.loading.set(false);
          this.error.set('Erreur lors du chargement des cultes.');
        },
      });
  }

  refresh(): void {
    this.loadServices();
  }

  resetFilters(): void {
    this.searchControl.setValue('', { emitEvent: false });
    this.statusControl.setValue('', { emitEvent: false });
    this.preacherControl.setValue('', { emitEvent: false });
    this.dateFromControl.setValue('', { emitEvent: false });
    this.dateToControl.setValue('', { emitEvent: false });
    this.activePeriod.set('');
    this.currentPage.set(1);
    this.loadServices();
  }

  // ──────────────────────────────────────────────────────────────
  // PAGINATION
  // ──────────────────────────────────────────────────────────────

  goToPage(page: number): void {
    if (page < 1 || page > this.totalPages()) return;
    this.currentPage.set(page);
    this.loadServices();
  }

  previousPage(): void {
    this.goToPage(this.currentPage() - 1);
  }

  nextPage(): void {
    this.goToPage(this.currentPage() + 1);
  }

  onPageSizeChange(size: string): void {
    this.pageSize.set(Number(size));
    this.currentPage.set(1);
    this.loadServices();
  }

  get pageSizeOptions(): number[] {
    return [10, 20, 50, 100];
  }

  // ──────────────────────────────────────────────────────────────
  // ACTIONS
  // ──────────────────────────────────────────────────────────────

  viewService(service: any): void {
    this.router.navigate(['/dashboard/cultes', service.id]);
  }

  editService(service: any, event: Event): void {
    event.stopPropagation();
    this.router.navigate(['/dashboard/cultes', service.id, 'edit']);
  }

  /**
   * ✅ Redirige vers la page d'enregistrement des présences
   */
  recordAttendance(service: any, event: Event): void {
    event.stopPropagation();
    this.router.navigate(['/dashboard/cultes', service.id, 'attendance']);
  }

  requestDelete(service: any, event: Event): void {
    event.stopPropagation();
    this.serviceToDelete.set(service);
    this.deleteDialogVisible.set(true);
  }

  confirmDelete(): void {
    const service = this.serviceToDelete();
    if (!service) return;

    this.deleting.set(true);
    this.serviceService
      .delete(service.id)
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (response) => {
          this.deleting.set(false);
          this.deleteDialogVisible.set(false);
          this.serviceToDelete.set(null);
          if (response.success) {
            this.loadServices();
          } else {
            this.error.set(response.message || 'Impossible de supprimer ce culte.');
          }
        },
        error: (err) => {
          console.error('❌ Erreur suppression:', err);
          this.deleting.set(false);
          this.deleteDialogVisible.set(false);
          this.serviceToDelete.set(null);
          this.error.set('Impossible de supprimer ce culte.');
        },
      });
  }

  cancelDelete(): void {
    this.deleteDialogVisible.set(false);
    this.serviceToDelete.set(null);
  }

  // ──────────────────────────────────────────────────────────────
  // HELPERS
  // ──────────────────────────────────────────────────────────────

  getPreacherName(service: any): string {
    return service.preacherName || '—';
  }

  getUserFullName(user: User): string {
    return user.fullName || `${user.firstName} ${user.lastName}`.trim();
  }

  getUserPhotoUrl(user: User): string {
    return this.userService.getPhotoUrl(user.photoUrl);
  }

  onImageError(event: Event): void {
    const img = event.target as HTMLImageElement;
    img.style.display = 'none';
  }

  getInitials(name: string): string {
    if (!name) return '?';
    const parts = name.trim().split(' ');
    if (parts.length === 1) return parts[0].charAt(0).toUpperCase();
    return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
  }

  // ──────────────────────────────────────────────────────────────
  // EXPORT (optionnel)
  // ──────────────────────────────────────────────────────────────

  exportServices(format: 'csv' | 'xlsx'): void {
    console.log('Export en', format, 'pas encore implémenté');
  }
}
