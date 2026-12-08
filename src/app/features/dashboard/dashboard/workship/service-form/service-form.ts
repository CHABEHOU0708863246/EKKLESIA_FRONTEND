// src/app/features/dashboard/services/service-form/service-form.component.ts

import { Component, computed, inject, OnDestroy, OnInit, signal } from '@angular/core';
import { CommonModule } from '@angular/common';
import { Router, RouterModule } from '@angular/router';
import { FormBuilder, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { Observable, Subject, catchError, distinctUntilChanged, forkJoin, map, of, shareReplay, takeUntil } from 'rxjs';
import { Church as ChurchService } from '../../../../../core/services/Church/church';
import { Church as ChurchModel } from '../../../../../core/models/Church/church.model';
import {
  ServiceAttendance,
  ServiceCreate,
  ServiceStatus,
  ServiceUpdate,
} from '../../../../../core/models/Events/service.model';
import { Site } from '../../../../../core/models/Church/site.model';
import { User } from '../../../../../core/models/Users/user.model';
import { Users, pastorToUser } from '../../../../../core/services/Users/users';
import { Service } from '../../../../../core/services/Worship/service';
import { CurrentAssignmentService } from '../../../../../core/services/Auth/current-assignment.service';
import { FormGuide, GuideStep } from '../../../../../core/components/form-guide/form-guide';
import { MultiPhotoUpload } from '../../../../../core/components/multi-photo-upload/multi-photo-upload';
import { AuthImageDirective } from '../../../../../core/directives/auth-image.directive';

/**
 * Cache mémoire de la liste des pasteurs (5 min) : le formulaire s'ouvre
 * instantanément après la première visite, même sur un réseau mobile lent.
 */
const PASTORS_CACHE_TTL_MS = 5 * 60 * 1000;
let pastorsCache: { at: number; list$: Observable<User[]> } | null = null;

type PreacherMode = 'internal' | 'external';

// ──────────────────────────────────────────────────────────────
// HELPERS RÔLES
// Le backend peut renvoyer les rôles sous plusieurs formes :
//   - codes techniques : 'PASTOR_PRINCIPAL', 'PASTEUR_SITE'
//   - libellés         : 'Pasteur Principal', 'Pasteur de Site'
//   - objets           : { id, name } / { code, label }
// On normalise tout avant comparaison.
// ──────────────────────────────────────────────────────────────

/** Majuscules, sans accents, sans séparateurs. 'Pasteur de Site' → 'PASTEURDESITE' */
function normalizeRole(value: unknown): string {
  if (!value) return '';
  const raw =
    typeof value === 'string'
      ? value
      : ((value as any).name ??
         (value as any).roleName ??
         (value as any).code ??
         (value as any).label ??
         '');
  return String(raw)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z]/g, '');
}

/** Rassemble tous les champs de rôle possibles renvoyés par l'API */
function extractRoles(user: any): string[] {
  return [user?.roles, user?.roleNames, user?.primaryRole]
    .flatMap((bucket) => (Array.isArray(bucket) ? bucket : bucket ? [bucket] : []))
    .map(normalizeRole)
    .filter(Boolean);
}

/** Un pasteur = tout rôle contenant PASTOR ou PASTEUR (exclut Super Administrateur) */
function isPastor(user: any): boolean {
  return extractRoles(user).some((r) => r.includes('PASTOR') || r.includes('PASTEUR'));
}

@Component({
  selector: 'app-service-form',
  standalone: true,
  imports: [CommonModule, ReactiveFormsModule, RouterModule, FormGuide, MultiPhotoUpload, AuthImageDirective],
  templateUrl: './service-form.html',
  styleUrls: ['./service-form.scss'],
})
export class ServiceForm implements OnInit, OnDestroy {
  private destroy$ = new Subject<void>();

  /** Guide d'utilisation (instructions + progression). */
  readonly guideSteps: GuideStep[] = [
    { icon: 'bx-calendar-event', tone: 'info', text: 'Renseignez le titre et la date/heure du culte (obligatoires).' },
    { icon: 'bx-user-voice', tone: 'primary', text: 'Sélectionnez le prédicateur et précisez le thème / texte biblique.' },
    { icon: 'bx-group', tone: 'warning', text: 'Enregistrez les effectifs de présence (obligatoire pour valider).' },
    { icon: 'bx-save', tone: 'success', text: 'Vérifiez les champs requis (*) puis enregistrez le culte.' },
  ];

  readonly ServiceStatus = ServiceStatus;

  // ── État ──
  saving = signal(false);
  error = signal<string | null>(null);
  isEditMode = signal(false);
  serviceId: string | null = null;

  // ── Listes ──
  churches = signal<ChurchModel[]>([]);
  loadingChurches = signal(false);
  sites = signal<Site[]>([]);
  loadingSites = signal(false);

  // ── Prédicateurs ──
  allPreachers = signal<User[]>([]);
  loadingPreachers = signal(false);
  preacherFilter = signal('');

  /** Liste filtrée côté client (nom, email, rôle) */
  filteredPreachers = computed(() => {
    const term = this.preacherFilter().trim().toLowerCase();
    const list = this.allPreachers();
    if (!term) return list;
    return list.filter((u) => {
      const name = this.getUserFullName(u).toLowerCase();
      const email = (u.email ?? '').toLowerCase();
      const role = this.getPreacherRoleLabel(u).toLowerCase();
      return name.includes(term) || email.includes(term) || role.includes(term);
    });
  });

  // ── Formulaire ──
  private readonly assignment = inject(CurrentAssignmentService);
  form: FormGroup;
  /** Photos sélectionnées (1 à 5) — RG-PHOTO. */
  selectedPhotos: File[] = [];
  /** Photos déjà enregistrées (édition). */
  existingPhotoIds: string[] = [];
  /** Photos existantes que l'utilisateur a retirées (supprimées après l'enregistrement). */
  removedPhotoIds: string[] = [];
  /** Liste des pasteurs ouverte (sélecteur avec recherche). */
  preacherListOpen = signal(false);
  /** Identifiant du pasteur choisi (miroir du contrôle, pour l'affichage). */
  private selectedPreacherId = signal<string>('');
  /** Pasteur actuellement sélectionné (affiché en carte). */
  selectedPreacher = computed(() => {
    const id = this.selectedPreacherId();
    return id ? this.allPreachers().find((u) => u.id === id) ?? null : null;
  });

  constructor(
    private fb: FormBuilder,
    private serviceService: Service,
    private churchService: ChurchService,
    private userService: Users,
    private router: Router
  ) {
    this.form = this.fb.group({
      title: ['', [Validators.required, Validators.minLength(3)]],
      date: ['', Validators.required],
      churchId: ['', Validators.required],
      siteId: [''],

      // ── Prédicateur ──
      preacherMode: ['internal' as PreacherMode, Validators.required],
      preacherId: [''],
      preacherName: [''],

      bibleText: [''],
      theme: [''],
      notes: [''],
      attendance: this.fb.group({
        men: [0, [Validators.min(0)]],
        women: [0, [Validators.min(0)]],
        children: [0, [Validators.min(0)]],
        visitors: [0, [Validators.min(0)]],
        acceptedJesus: [0, [Validators.min(0)]],
        notAcceptedJesus: [0, [Validators.min(0)]],
        observation: [''],
        photoUrl: [''],
        visitorNames: [[]],
      }),
    });
  }

  ngOnInit(): void {
    const urlSegments = this.router.url.split('/');
    if (urlSegments.includes('edit')) {
      this.isEditMode.set(true);
      const idIndex = urlSegments.indexOf('edit') - 1;
      this.serviceId = urlSegments[idIndex] || null;
      if (this.serviceId) {
        this.loadServiceData(this.serviceId);
      }
    }

    this.loadChurches();
    this.applyDefaultAssignment();
    this.loadPreachers();

    this.form.get('churchId')?.valueChanges
      .pipe(distinctUntilChanged(), takeUntil(this.destroy$))
      .subscribe((churchId: string) => {
        this.form.get('siteId')?.setValue('');
        this.sites.set([]);
        if (churchId) this.loadSites(churchId);
      });

    this.form.get('preacherId')?.valueChanges
      .pipe(takeUntil(this.destroy$))
      .subscribe((id: string) => this.selectedPreacherId.set(id || ''));

    this.form.get('preacherMode')?.valueChanges
      .pipe(distinctUntilChanged(), takeUntil(this.destroy$))
      .subscribe((mode: PreacherMode) => this.applyPreacherMode(mode, true));

    this.applyPreacherMode('internal', false);
  }

  ngOnDestroy(): void {
    this.destroy$.next();
    this.destroy$.complete();
  }

  /** Total hors enfants : Hommes + Femmes + Nouveaux (visiteurs). */
  attendanceTotalHorsEnfants(): number {
    const a = this.form.get('attendance')?.value || {};
    return (a.men || 0) + (a.women || 0) + (a.visitors || 0);
  }

  /** Total avec enfants : hors enfants + enfants. */
  attendanceTotalAvecEnfants(): number {
    const a = this.form.get('attendance')?.value || {};
    return this.attendanceTotalHorsEnfants() + (a.children || 0);
  }

  // ──────────────────────────────────────────────────────────────
  // PRÉDICATEUR
  // ──────────────────────────────────────────────────────────────

  private applyPreacherMode(mode: PreacherMode, reset: boolean): void {
    const idCtrl = this.form.get('preacherId');
    const nameCtrl = this.form.get('preacherName');
    if (!idCtrl || !nameCtrl) return;

    if (mode === 'external') {
      if (reset) idCtrl.setValue('', { emitEvent: false });
      idCtrl.clearValidators();
      nameCtrl.setValidators([Validators.required, Validators.minLength(3)]);
    } else {
      if (reset) nameCtrl.setValue('', { emitEvent: false });
      idCtrl.setValidators([Validators.required]);
      nameCtrl.clearValidators();
    }
    idCtrl.updateValueAndValidity({ emitEvent: false });
    nameCtrl.updateValueAndValidity({ emitEvent: false });
  }

  onPreacherFilterInput(event: Event): void {
    this.preacherFilter.set((event.target as HTMLInputElement).value ?? '');
    this.preacherListOpen.set(true);
  }

  selectPreacher(user: User): void {
    const ctrl = this.form.get('preacherId');
    ctrl?.setValue(user.id);
    ctrl?.markAsTouched();
    this.preacherFilter.set('');
    this.preacherListOpen.set(false);
  }

  changePreacher(): void {
    this.preacherListOpen.set(true);
  }

  get isExternalPreacher(): boolean {
    return this.form.get('preacherMode')?.value === 'external';
  }

  getPreacherRoleLabel(user: User): string {
    const roles = extractRoles(user);
    if (roles.some((r) => r.includes('PRINCIPAL'))) return 'Pasteur principal';
    if (roles.some((r) => r.includes('SITE'))) return 'Pasteur de site';
    return 'Pasteur';
  }

  /** Nom du pasteur sélectionné, pour l'envoi au backend */
  private resolvePreacherName(preacherId: string): string {
    const found = this.allPreachers().find((u) => u.id === preacherId);
    return found ? this.getUserFullName(found) : '';
  }

  // ──────────────────────────────────────────────────────────────
  // CHARGEMENT DES DONNÉES (édition)
  // ──────────────────────────────────────────────────────────────

  private loadServiceData(id: string): void {
    this.serviceService.getById(id).subscribe({
      next: (response: any) => {
        if (response) {
          this.populateForm(response);
        } else {
          this.error.set('Impossible de charger le culte.');
        }
      },
      error: () => this.error.set('Erreur lors du chargement du culte.'),
    });
  }

  private populateForm(service: any): void {
    const hasInternalPreacher = !!service.preacherId;
    const mode: PreacherMode = hasInternalPreacher
      ? 'internal'
      : service.preacherName
        ? 'external'
        : 'internal';

    this.form.patchValue({
      title: service.title,
      date: this.formatDateInput(service.date),
      churchId: service.churchId,
      siteId: service.siteId || '',
      preacherMode: mode,
      preacherId: service.preacherId || '',
      preacherName: hasInternalPreacher ? '' : (service.preacherName || ''),
      bibleText: service.bibleText || '',
      theme: service.theme || '',
      notes: service.notes || '',
      attendance: {
        men: service.attendance?.men || 0,
        women: service.attendance?.women || 0,
        children: service.attendance?.children || 0,
        visitors: service.attendance?.visitors || 0,
        acceptedJesus: service.attendance?.acceptedJesus || 0,
        notAcceptedJesus: service.attendance?.notAcceptedJesus || 0,
        observation: service.attendance?.observation || '',
        photoUrl: service.attendance?.photoUrl || '',
        visitorNames: service.attendance?.visitorNames || [],
      },
    });

    // Photos déjà enregistrées (RG-PHOTO) : liste prioritaire, repli sur la photo unique.
    const urls: string[] = Array.isArray((service.attendance as any)?.photoUrls) && (service.attendance as any).photoUrls.length
      ? (service.attendance as any).photoUrls
      : (service.attendance?.photoUrl ? [service.attendance.photoUrl] : []);
    this.existingPhotoIds = urls;
    this.removedPhotoIds = [];

    this.applyPreacherMode(mode, false);

    if (service.churchId) this.loadSites(service.churchId);
  }

  // ──────────────────────────────────────────────────────────────
  // CHARGEMENT DES LISTES
  // ──────────────────────────────────────────────────────────────

  /** Préremplit l'église + le site de l'utilisateur connecté (création uniquement). */
  private applyDefaultAssignment(): void {
    if (this.isEditMode()) return;
    this.assignment.get().pipe(takeUntil(this.destroy$)).subscribe((a) => {
      if (!a.churchId) return;
      this.loadSites(a.churchId);
      this.form.patchValue({ churchId: a.churchId, siteId: a.siteId ?? '' }, { emitEvent: false });
    });
  }

  private loadChurches(): void {
    this.loadingChurches.set(true);
    this.churchService.getAllChurches().subscribe({
      next: (response) => {
        if (response.success && response.data) {
          this.churches.set(response.data as any);
        }
        this.loadingChurches.set(false);
      },
      error: () => this.loadingChurches.set(false),
    });
  }

  private loadSites(churchId: string): void {
    this.loadingSites.set(true);
    this.churchService.getSitesByChurchId(churchId).subscribe({
      next: (response) => {
        if (response.success && response.data) {
          this.sites.set(response.data as any);
        }
        this.loadingSites.set(false);
      },
      error: () => this.loadingSites.set(false),
    });
  }

  /**
   * Charge les pasteurs via l'endpoint dédié `/User/pastors` (accessible aux
   * non-administrateurs : pasteur de site, secrétaire…). L'ancien appel
   * `getUsers()` exigeait User_Create et renvoyait un 403 « Accès refusé »,
   * ce qui vidait le sélecteur de pasteur et bloquait la création de culte.
   */
  private loadPreachers(): void {
    this.loadingPreachers.set(true);
    if (!pastorsCache || Date.now() - pastorsCache.at > PASTORS_CACHE_TTL_MS) {
      const list$ = this.userService.getPastors('', 1, 500).pipe(
        map((response) => {
          if (!response?.success) throw new Error(response?.message || 'pastors');
          return (response?.data?.items ?? []).map(pastorToUser) as User[];
        }),
        shareReplay(1),
      );
      pastorsCache = { at: Date.now(), list$ };
    }

    pastorsCache.list$
      .pipe(takeUntil(this.destroy$))
      .subscribe({
        next: (pastors) => {
          this.allPreachers.set(pastors);
          this.loadingPreachers.set(false);
        },
        error: (err) => {
          pastorsCache = null; // nouvel essai à la prochaine ouverture
          console.error('❌ Échec chargement pasteurs', err?.status, err?.error);
          this.allPreachers.set([]);
          this.loadingPreachers.set(false);
        },
      });
  }

  retryLoadPreachers(): void {
    pastorsCache = null;
    this.loadPreachers();
  }

  // ──────────────────────────────────────────────────────────────
  // PHOTO (upload)
  // ──────────────────────────────────────────────────────────────

  /** Callback du composant multi-photos (1 à 5). */
  onPhotosChange(files: File[]): void {
    this.selectedPhotos = files;
  }

  /** Photo existante retirée volontairement par l'utilisateur. */
  onExistingPhotoRemoved(id: string): void {
    if (!this.removedPhotoIds.includes(id)) this.removedPhotoIds.push(id);
  }

  private get keptPhotoIds(): string[] {
    return this.existingPhotoIds.filter((id) => !this.removedPhotoIds.includes(id));
  }

  /** URL d'aperçu d'une photo de culte déjà enregistrée. */
  readonly resolvePhotoUrl = (id: string): string => this.serviceService.getPhotoUrl(id);

  // ──────────────────────────────────────────────────────────────
  // VALIDATION & SOUMISSION
  // ──────────────────────────────────────────────────────────────

  isFieldInvalid(field: string): boolean {
    const control = this.form.get(field);
    return !!control && control.invalid && (control.dirty || control.touched);
  }

  submit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.error.set('Veuillez corriger les champs invalides.');
      return;
    }

    // RG-PHOTO : au moins une photo justificative (1 à 5).
    if ((this.selectedPhotos.length + this.keptPhotoIds.length) < 1) {
      this.error.set('Au moins une photo justificative est obligatoire (1 à 5 photos).');
      return;
    }

    const rawValue = this.form.value;
    const isExternal = rawValue.preacherMode === 'external';

    const preacherId = isExternal ? undefined : (rawValue.preacherId || undefined);
    const preacherName = isExternal
      ? (rawValue.preacherName || '').trim()
      : this.resolvePreacherName(rawValue.preacherId);

    this.saving.set(true);
    this.error.set(null);

    const payload: ServiceCreate = {
      title: rawValue.title,
      date: rawValue.date,
      churchId: rawValue.churchId,
      siteId: rawValue.siteId || undefined,
      preacherId,
      preacherName: preacherName || undefined,
      bibleText: rawValue.bibleText || undefined,
      theme: rawValue.theme || undefined,
      // Règle client : un culte enregistré est toujours « Terminé ».
      status: ServiceStatus.Completed,
      notes: rawValue.notes || undefined,
      attendance: {
        men: rawValue.attendance?.men || 0,
        women: rawValue.attendance?.women || 0,
        children: rawValue.attendance?.children || 0,
        visitors: rawValue.attendance?.visitors || 0,
        acceptedJesus: rawValue.attendance?.acceptedJesus || 0,
        notAcceptedJesus: rawValue.attendance?.notAcceptedJesus || 0,
        observation: rawValue.attendance?.observation || '',
        visitorNames: rawValue.attendance?.visitorNames || [],
      },
    };

    const request$ = this.isEditMode() && this.serviceId
      ? this.serviceService.update(this.serviceId, payload)
      : this.serviceService.create(payload);

    request$.pipe(takeUntil(this.destroy$)).subscribe({
      next: (response: any) => {
        this.saving.set(false);
        if (response && response.isSuccess !== false && response.id) {
          this.syncPhotos(response.id);
        } else {
          this.error.set(response?.errorMessage || "Erreur lors de l'enregistrement.");
        }
      },
      error: (err) => {
        console.error('❌ Erreur:', err);
        this.saving.set(false);
        this.error.set(err?.error?.errorMessage || 'Une erreur est survenue.');
      },
    });
  }

  // ──────────────────────────────────────────────────────────────
  // UPLOAD DE LA PHOTO (après création du culte)
  // ──────────────────────────────────────────────────────────────

  /**
   * Photos après enregistrement : les photos existantes sont TOUJOURS conservées
   * (le serveur les garde) ; seules celles que l'utilisateur a retirées sont
   * supprimées, puis les nouvelles sont ajoutées.
   */
  private syncPhotos(serviceId: string): void {
    const removals = this.isEditMode() ? [...this.removedPhotoIds] : [];
    if (!removals.length && !this.selectedPhotos.length) {
      this.router.navigate(['/dashboard/cultes']);
      return;
    }

    this.saving.set(true);
    const delete$ = removals.length
      ? forkJoin(removals.map((id) => this.serviceService.deletePhoto(serviceId, id).pipe(catchError(() => of(null)))))
      : of([]);

    delete$.pipe(takeUntil(this.destroy$)).subscribe(() => {
      if (!this.selectedPhotos.length) {
        this.saving.set(false);
        this.router.navigate(['/dashboard/cultes']);
        return;
      }
      this.serviceService.uploadPhotos(serviceId, this.selectedPhotos)
        .pipe(takeUntil(this.destroy$))
        .subscribe({
          next: () => {
            this.saving.set(false);
            this.router.navigate(['/dashboard/cultes']);
          },
          error: (err) => {
            this.saving.set(false);
            this.error.set(err?.error?.message || "Le culte est enregistré, mais l'envoi des photos a échoué. Réessayez.");
            // Le culte existe désormais : on bascule en modification pour réessayer.
            this.existingPhotoIds = this.keptPhotoIds;
            this.removedPhotoIds = [];
            if (!this.isEditMode()) {
              this.isEditMode.set(true);
              this.serviceId = serviceId;
            }
          },
        });
    });
  }

  // ──────────────────────────────────────────────────────────────
  // UTILITAIRES
  // ──────────────────────────────────────────────────────────────

  /** Date au format du champ datetime-local, en heure LOCALE (pas UTC). */
  private formatDateInput(date: string): string {
    if (!date) return '';
    const d = new Date(date);
    if (isNaN(d.getTime())) return '';
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  getUserFullName(user: User): string {
    return user.fullName || `${user.firstName ?? ''} ${user.lastName ?? ''}`.trim();
  }

  cancel(): void {
    this.router.navigate(['/dashboard/cultes']);
  }
}
