import { useState, useCallback, useEffect } from "react"
import { toast } from "sonner"
import { searchPatients, listPatients, resourcesOfType, type Patient } from "@/lib/api-client"
import { formatHumanName, Input, Button, Spinner, Badge } from "@max-health-inc/shared-ui"
import { SelectableRow, SelectableRowList, Fact } from "@/components/SelectableRow"
import { Search, User, Calendar, Hash, ChevronLeft, ChevronRight } from "lucide-react"

const PAGE_SIZE = 10

interface PatientListProps {
  onSelect: (patient: Patient) => void
  selected: Patient | null
  /** Offered when the list may leave a patient out: where to ask them for access. */
  consentAppUrl: string | null
}

export function PatientList({ onSelect, selected, consentAppUrl }: PatientListProps) {
  const [query, setQuery] = useState("")
  const [birthDate, setBirthDate] = useState("")
  const [narrow, setNarrow] = useState(false)
  const [searchResults, setSearchResults] = useState<Patient[]>([])
  const [searchComplete, setSearchComplete] = useState(true)
  const [loading, setLoading] = useState(false)
  const [searched, setSearched] = useState(false)

  // Paginated browse state
  const [browsePatients, setBrowsePatients] = useState<Patient[]>([])
  const [browseTotal, setBrowseTotal] = useState<number | null>(null)
  const [browseOffset, setBrowseOffset] = useState(0)
  const [browseLoading, setBrowseLoading] = useState(false)

  const loadPage = useCallback(async (offset: number) => {
    setBrowseLoading(true)
    try {
      const bundle = await listPatients(offset, PAGE_SIZE)
      setBrowsePatients(resourcesOfType(bundle, "Patient"))
      setBrowseTotal(bundle.total ?? null)
      setBrowseOffset(offset)
    } catch (err) {
      // Auth errors are already reported via shared-ui bus; only toast non-auth errors
      toast.error("Failed to load patients", {
        description: err instanceof Error ? err.message : "Unknown error"
      })
    } finally {
      setBrowseLoading(false)
    }
  }, [])

  // Load initial patient list on mount
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- data fetching on mount
    void loadPage(0)
  }, [loadPage])

  const doSearch = useCallback(async () => {
    const q = query.trim()
    if (!q) {
      setSearched(false)
      setSearchResults([])
      return
    }
    setLoading(true)
    try {
      const results = await searchPatients(q, birthDate)
      setSearchResults(results.patients)
      setSearchComplete(results.complete)
      setNarrow(results.narrow)
      setSearched(true)
    } catch (err) {
      // Auth errors already routed globally; toast the rest
      const msg = err instanceof Error ? err.message : "Search failed"
      setSearchResults([])
      setNarrow(false)
      toast.error("Patient search failed", { description: msg })
    } finally {
      setLoading(false)
    }
  }, [query, birthDate])

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault()
      void doSearch()
    }
  }

  const clearSearch = () => {
    setQuery("")
    setBirthDate("")
    setNarrow(false)
    setSearched(false)
    setSearchResults([])
  }

  // Determine which list to show
  const showSearchResults = searched || loading
  const displayPatients = showSearchResults ? searchResults : browsePatients
  const isLoading = showSearchResults ? loading : browseLoading
  const mayLeaveOut = showSearchResults ? searched && (searchResults.length === 0 || !searchComplete) : browsePatients.length === 0 || browseTotal === null
  const consentRequestUrl = !isLoading && mayLeaveOut ? consentAppUrl : null

  return (
    <div className="space-y-4">
      {/* Search bar */}
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            type="text"
            placeholder="Search by name or MRN..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            className="pl-9"
            autoFocus
          />
        </div>
        <Input
          type="date"
          aria-label="Date of birth"
          value={birthDate}
          onChange={(e) => setBirthDate(e.target.value)}
          onKeyDown={handleKeyDown}
          className="w-40"
        />
        <Button onClick={() => void doSearch()} disabled={loading || !query.trim()}>
          {loading ? <Spinner size="sm" /> : "Search"}
        </Button>
        {searched && (
          <Button variant="ghost" onClick={clearSearch} size="sm" className="text-xs">
            Clear
          </Button>
        )}
      </div>

      {/* Loading state */}
      {isLoading && (
        <div className="flex flex-col items-center justify-center py-8 gap-2">
          <Spinner size="lg" />
          <p className="text-muted-foreground text-sm">
            {showSearchResults ? "Searching..." : "Loading patients..."}
          </p>
        </div>
      )}

      {!isLoading && searched && narrow && (
        <div className="text-center text-muted-foreground text-sm" role="status">
          Several patients match. Add their date of birth, or search by their MRN.
        </div>
      )}

      {!isLoading && searched && searchResults.length === 0 && !narrow && (
        <div className="text-center py-8 text-muted-foreground text-sm">
          No patients found. Try a different search term.
        </div>
      )}

      {/* Patient list */}
      {!isLoading && displayPatients.length > 0 && (
        <>
          {!showSearchResults && (
            <p className="text-xs text-muted-foreground">
              {browseTotal !== null ? `${browseTotal} patients` : "All patients"} — select one or search above
            </p>
          )}
          <SelectableRowList>
            {displayPatients.map((patient) => (
              <PatientRow
                key={patient.id}
                patient={patient}
                isSelected={selected?.id === patient.id}
                onSelect={onSelect}
              />
            ))}
          </SelectableRowList>

          {/* Pagination (browse mode only) */}
          {!showSearchResults && browseTotal !== null && browseTotal > PAGE_SIZE && (
            <div className="flex items-center justify-between pt-2">
              <Button
                variant="outline"
                size="sm"
                disabled={browseOffset === 0 || browseLoading}
                onClick={() => void loadPage(Math.max(0, browseOffset - PAGE_SIZE))}
              >
                <ChevronLeft className="h-4 w-4 mr-1" />
                Previous
              </Button>
              <span className="text-xs text-muted-foreground">
                {browseOffset + 1}–{Math.min(browseOffset + PAGE_SIZE, browseTotal)} of {browseTotal}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={browseOffset + PAGE_SIZE >= browseTotal || browseLoading}
                onClick={() => void loadPage(browseOffset + PAGE_SIZE)}
              >
                Next
                <ChevronRight className="h-4 w-4 ml-1" />
              </Button>
            </div>
          )}
        </>
      )}

      {consentRequestUrl && (
        <p className="text-center text-sm text-muted-foreground">
          Not finding your patient?{" "}
          <a href={consentRequestUrl} target="_blank" rel="noopener noreferrer" className="underline text-primary" data-testid="consent-request-link">
            Ask them for access in Consent Manager
          </a>
        </p>
      )}
    </div>
  )
}

function PatientRow({
  patient,
  isSelected,
  onSelect,
}: {
  patient: Patient
  isSelected: boolean
  onSelect: (p: Patient) => void
}) {
  const mrn = patient.identifier?.find(
    (i) => i.type?.coding?.[0]?.code === "MR",
  )?.value

  return (
    <SelectableRow
      testId="patient-row"
      resourceId={patient.id}
      icon={User}
      title={formatHumanName(patient.name)}
      isSelected={isSelected}
      onSelect={() => onSelect(patient)}
      facts={
        <>
          <Fact icon={Hash}>{mrn ?? patient.id}</Fact>
          {patient.birthDate && <Fact icon={Calendar}>{patient.birthDate}</Fact>}
          {patient.gender && <Badge variant="outline" className="text-xs px-1.5 py-0">{patient.gender}</Badge>}
        </>
      }
    />
  )
}
