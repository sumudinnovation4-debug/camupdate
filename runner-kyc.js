// Extra identity fields on the Swift runner application form.
(function(){
const F=[['full_name','Full name (as on school ID)'],['nin','NIN (11 digits)'],['matric','Matric number'],['school_email','School email (optional)'],['address','Where you stay'],['kin_name','Next of kin name'],['kin_phone','Next of kin phone']];
new MutationObserver(()=>{const n=document.getElementById('applyNote');if(!n||document.getElementById('kyc'))return;
const d=document.createElement('div');d.id='kyc';
d.innerHTML=F.map(([k,l])=>`<input class="form-textarea" style="min-height:0;margin:5px 0" id="k_${k}" placeholder="${l}">`).join('')+'<label>School ID card<input type="file" accept="image/*" id="k_id"></label><br><label>Photo of your face<input type="file" accept="image/*" capture="user" id="k_selfie"></label><p style="font-size:12px">Only Camplugie admins and your campus lead can see these, to protect buyers’ goods.</p>';
n.after(d)}).observe(document.documentElement,{childList:true,subtree:true});
window.saveRunnerKyc=async(uid,uni)=>{
 const{data:had}=await sb.from('runner_kyc').select('user_id').eq('user_id',uid).maybeSingle();if(had)return true;
 const row={user_id:uid,university_id:uni};for(const[k]of F)row[k]=document.getElementById('k_'+k).value.trim();
 const files=['id','selfie'].map(k=>document.getElementById('k_'+k).files[0]);
 if(F.some(([k])=>k!=='school_email'&&!row[k])||!/^\d{11}$/.test(row.nin)||files.some(f=>!f)){alert('Fill every field, an 11-digit NIN, and add both photos.');return false}
 for(const[i,k]of['id','selfie'].entries()){row[k+'_path']=`${uid}/${k}-${Date.now()}`;const{error}=await sb.storage.from('runner-kyc').upload(row[k+'_path'],files[i]);if(error){alert('Upload failed: '+error.message);return false}}
 const{error}=await sb.from('runner_kyc').insert(row);if(error)alert(error.message);return !error;
};
})();
